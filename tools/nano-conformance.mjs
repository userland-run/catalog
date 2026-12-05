#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Headless nano conformance runner. Loads a candidate static RV64GC ELF on the
// real nano WASM runtime — the exact build that ships to browsers — and emits a
// machine-readable verdict. This is `nano/test/run.mjs` distilled to a library
// with: a deterministic clock + seeded RNG (so golden stdout is reproducible),
// a separated stdout/stderr capture, and per-syscall coverage counting.
//
// Two passes (see the catalog publish.yml):
//   NANOVM_WASM=nano.min.wasm   node nano-conformance.mjs <elf> --recipe <dir> --report verdict.json
//   NANOVM_WASM=nano.trace.wasm node nano-conformance.mjs <elf> --recipe <dir> --trace --merge verdict.json
//
// The first proves pass/fail + golden output + budgets on the plain runtime; the
// second fills in the syscall map from nano.trace.wasm's per-syscall debug_log.
//
// Verdict shape (spec §5.2):
//   { loaded, exitCode, stdoutSha256, faulted, enosys,
//     syscalls: { "<nr>": count, ... }, instructions, wallMs, peakRamMb }
//
// Two run.json knobs let otherwise-nondeterministic tools be conformed:
//   "stdin": "<string>" | ["chunk", ...]   — seeds the guest's stdin so read(0)
//        returns it (then EOF). Lets filter/interactive tools (fzf --filter, less)
//        produce a stable golden.
//   "net": [{ "url": "https://…", "response": "fixtures/resp.bin" }]  — record/replay
//        for NET tools (curl/wget shims) that talk to the host /dev/__net__ device.
//        Instead of a live fetch, the harness replays the recorded fixture bytes,
//        framed as an HTTP/1.1 response, so NET tools golden-conform. The fixture
//        path resolves like `load[].from` (relative to the recipe's test/ dir). A
//        fixture that already begins with "HTTP/1.1 " is served verbatim; otherwise
//        it is treated as the raw body and wrapped in a synthetic 200. A url of "*"
//        is a catch-all; an unmatched url replays a deterministic 404.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve, relative, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// nano's own MemFS and single-process FS dispatcher, vendored verbatim
// (tools/vendor/PINNED.md, tools/vendor/sync-nano.sh).
import { MemFS } from "./vendor/nano/kernel/vfs/memfs.mjs";
import { createHarnessFs } from "./vendor/nano/test/lib/harness-fs.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Deterministic host environment — the key to a stable golden stdoutSha256.
const FROZEN_EPOCH_MS = 1_735_689_600_000; // 2025-01-01T00:00:00Z, fixed
function makeSeededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    // mulberry32 — small, deterministic float in [0,1)
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- VM struct offsets ----
// From the nano release's vm-layout.mjs (generated from nano's types.rs),
// staged next to the wasm by tools/import/node/runtime.mjs, or NANO_LAYOUT=<file>.
// The vendored dispatcher reads every offset from it. Taken per pass from the
// pass's own wasm, so a module that imports runPass never pairs one release's
// wasm with another's layout.
let LAYOUT, L_VM, L_FD, L_RQ, OFF_SP, OFF_A0, OFF_BRK_START, OFF_BRK_CURRENT, OFF_STATUS, FD_TABLE_OFF, FD_ENTRY_SIZE, MAX_FDS;
async function useLayout(wasmPath) {
  const file = process.env.NANO_LAYOUT || join(dirname(resolve(wasmPath)), "vm-layout.mjs");
  if (!existsSync(file)) {
    throw new Error(`no vm-layout.mjs next to ${wasmPath} (set NANO_LAYOUT): the runner needs the nano release's layout`);
  }
  LAYOUT = { ...(await import(pathToFileURL(resolve(file)).href)), source: file };
  ({ VM: L_VM, FD_ENTRY: L_FD, FS_REQUEST: L_RQ } = LAYOUT);
  OFF_SP = L_VM.x + 2 * 8;   // x[2]
  OFF_A0 = L_VM.x + 10 * 8;  // x[10]
  OFF_BRK_START = L_VM.brk_start;
  OFF_BRK_CURRENT = L_VM.brk_current;
  OFF_STATUS = L_VM.status;
  FD_TABLE_OFF = L_VM.fd_table; FD_ENTRY_SIZE = L_FD.size; MAX_FDS = LAYOUT.MAX_FDS;
}
const FD_TYPE_STDIN = 1, FD_TYPE_FILE = 4;

// Syscall numbers (RISC-V Linux) this file handles itself
const SYS_OPENAT = 56, SYS_CLOSE = 57, SYS_LSEEK = 62, SYS_READ = 63, SYS_WRITE = 64,
      SYS_PPOLL = 73, SYS_FSTAT = 80;
// The /dev/__net__ fd's host_fd (nano's NET_SENTINEL_FD)
const NET_FD = -98;

// Seeded-stdin feed chunk: must stay <= the guest tty ring capacity (8192) so a
// push into an empty ring never overflows/drops bytes.
const STDIN_CHUNK = 4096;

/**
 * Run one conformance pass.
 * @param {object} o
 * @param {string} o.wasmPath  path to nano.min.wasm or nano.trace.wasm
 * @param {Uint8Array} o.elf   candidate ELF bytes
 * @param {object} o.run       parsed run.json
 * @param {string} o.recipeDir recipe directory (to resolve `load` fixtures)
 * @returns {object} verdict
 */
export async function runPass({ wasmPath, elf, run, recipeDir, treeDir }) {
  await useLayout(wasmPath);
  const wasmBytes = readFileSync(wasmPath);
  const ramMb = Number(run.ramMb) > 0 ? Number(run.ramMb) : 1024;
  const RAM_SIZE = ramMb * 1024 * 1024;
  const ramPages = Math.max(3072, Math.floor(RAM_SIZE / 65536)); // >= module initial
  const slackPages = process.env.NANO_MEM_SLACK_PAGES ? Number(process.env.NANO_MEM_SLACK_PAGES) : 0;
  const memory = new WebAssembly.Memory({ initial: ramPages + slackPages, maximum: 32768, shared: true });

  // Capture stdout/stderr as bytes (stdout is hashed for the golden compare).
  const stdoutChunks = [];
  const stderrChunks = [];
  const syscalls = {};
  const rand = makeSeededRandom(0xC0FFEE);
  let aborted = false;

  const imports = {
    env: {
      memory,
      abort_js() { aborted = true; throw new Error("abort_js"); },
      debug_log(v) {
        if (((v >>> 24) & 0xff) === 0x0a) {
          const nr = v & 0xffff;
          syscalls[nr] = (syscalls[nr] || 0) + 1;
        } else if (process.env.NANO_DEBUG_FAULT && (((v >>> 24) & 0xff) >= 0x7a && ((v >>> 24) & 0xff) <= 0x7e)) {
          // mem.rs dbg_check: 0x7A/0x7B/0x7C = addr bits 0-23/24-47/48-63,
          // 0x7D/0x7E = guest pc bits 0-23/24-47
          if (!globalThis.__oob) globalThis.__oob = { parts: {}, count: 0 };
          const o = globalThis.__oob;
          o.parts[(v >>> 24) & 0xff] = BigInt(v & 0xffffff);
          if (((v >>> 24) & 0xff) === 0x7e && o.count < 12) {
            const addr = (o.parts[0x7c] << 48n) | (o.parts[0x7b] << 24n) | o.parts[0x7a];
            const pc = (o.parts[0x7e] << 24n) | o.parts[0x7d];
            console.error(`[oob] guest access addr=0x${addr.toString(16)} pc=0x${pc.toString(16)}`);
            o.count++;
          }
        } else if (process.env.NANO_DEBUG_FAULT && (((v >>> 24) & 0xff) === 0x1e || ((v >>> 24) & 0xff) === 0x1f)) {
          // sys_mmap bump-allocator ENOMEM: 0x1E = next_addr KB, 0x1F = len KB
          const kind = ((v >>> 24) & 0xff) === 0x1e ? "mmap ENOMEM next_addr" : "mmap ENOMEM len";
          console.error(`[debug] ${kind} = ${(v & 0xffffff)} KB (${((v & 0xffffff) / 1024).toFixed(1)} MB)`);
        }
      },
      emscripten_random() { return rand(); },           // nano <= 0.3.0
      emscripten_date_now() { return FROZEN_EPOCH_MS; }, // nano <= 0.3.0
      // nano >= 0.4.0 (ABI 1): the same seeded randomness and frozen clock.
      host_random_fill(ptr, len) {
        const b = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
        for (let i = 0; i < b.length; i++) b[i] = Math.floor(rand() * 256);
      },
      host_now_ms() { return FROZEN_EPOCH_MS; },
      // Every pipe empty with both ends open, as nano's own harness (test/run.mjs)
      // reports: this runner keeps no pipe buffers. 0 would mean "no writer", so
      // every read end would poll as EOF and node's libuv, which polls its own
      // pipe, would spin in epoll_pwait/read until the instruction cap.
      host_pipe_state() { return (1 << 24) | (1 << 25); },
      console_write(fd, ptr, len) {
        const bytes = new Uint8Array(memory.buffer.slice(ptr, ptr + len));
        if (fd === 2) stderrChunks.push(bytes); else stdoutChunks.push(bytes);
      },
    },
  };

  const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
  const X = instance.exports;
  // The wasm and the layout must speak the same ABI (nano's handshake).
  if (typeof X.vm_abi_version === "function" && X.vm_abi_version() !== LAYOUT.VM_ABI_VERSION) {
    throw new Error(`nano.wasm speaks ABI ${X.vm_abi_version()}, the layout (${LAYOUT.source}) ABI ${LAYOUT.VM_ABI_VERSION}`);
  }

  const vmPtr = X.vm_create(RAM_SIZE);
  if (vmPtr === 0) {
    return verdict({ loaded: false, exitCode: -1, stdout: [], stderr: stderrChunks, faulted: true,
                     enosys: false, syscalls, instructions: 0, wallMs: 0, peakRamMb: 0 });
  }
  const ramPtr = X.vm_ram_ptr(vmPtr);

  // Load the candidate ELF at guest offset 0.
  new Uint8Array(memory.buffer).set(elf, ramPtr);
  const loadRc = X.vm_load_elf(vmPtr, 0, elf.length);
  if (loadRc !== 0) {
    return verdict({ loaded: false, exitCode: -1, stdout: [], stderr: stderrChunks, faulted: false,
                     enosys: false, syscalls, instructions: 0, wallMs: 0, peakRamMb: 0 });
  }

  const dv = new DataView(memory.buffer);
  setupStack(dv, memory, ramPtr, vmPtr, RAM_SIZE, run.cmd || ["app"], run.env || {});

  const memfs = seedFs(RAM_SIZE, ramMb);
  const fsh = createHarnessFs({ X, memory, vmPtr, memfs, layout: LAYOUT });
  // `load[].from` is relative to the recipe's test/ dir (where run.json lives),
  // matching the spec — e.g. "fixtures/corpus.txt".
  const testDir = resolve(recipeDir, "test");
  loadFixtures(memfs, run.load || [], testDir);
  if (treeDir) loadTree(memfs, treeDir);

  // Deterministic I/O fixtures: seeded stdin (M1) and NET record/replay (B3).
  const io = { stdin: buildStdin(run.stdin), net: buildNetState(run.net, testDir) };

  // Seed stdin into the in-VM tty ring. Interactive mode makes an empty read park
  // (FS_PENDING) instead of EOF-ing immediately, so the run loop can feed the
  // remaining chunks incrementally (the ring is only 8192 bytes). The first chunk
  // is pushed up front; the rest follow on each park, then EOF.
  if (io.stdin) {
    if (typeof X.vm_stdin_set_interactive === "function") X.vm_stdin_set_interactive(vmPtr, 1);
    feedStdin(X, memory, vmPtr, io.stdin);
  }

  // ---- exec loop ----
  // Exact instruction count comes from nano's block-cache counters
  // (block_insns + baseline_insns), which start at 0 for a fresh VM. Far more
  // precise than the per-step budget delta, which is granular to one BUDGET.
  const totalInsns = () => {
    if (typeof X.debug_block_insns !== "function") return 0;
    return Number(X.debug_block_insns()) + Number(X.debug_baseline_insns());
  };
  let enosys = false;
  let faulted = false;
  let exitCode = -1;
  let instructions = 0;
  const BUDGET = 1_000_000;
  const maxInstr = Number(run?.expect?.maxInstructions) > 0 ? Number(run.expect.maxInstructions) : 5e9;
  const hardInstrCap = maxInstr * 2;        // bound runaway; gate soft-fails on the real count
  const maxWallMs = Number(run?.expect?.maxWallMs) > 0 ? Number(run.expect.maxWallMs) : 60_000;
  const hardWallMs = maxWallMs * 2;
  const t0 = Date.now();
  let budgetExceeded = false;

  for (;;) {
    instructions = totalInsns();
    if (instructions >= hardInstrCap || (Date.now() - t0) >= hardWallMs) { budgetExceeded = true; break; }
    try {
      X.vm_step(vmPtr, BUDGET);
    } catch (e) {
      faulted = true;
      if (process.env.NANO_DEBUG_FAULT) {
        console.error(`[fault] vm_step threw: ${e && e.message || e}; pc=0x${(X.debug_pc?.(vmPtr) ?? 0).toString(16)} fault_pc=0x${(X.debug_fault_pc?.(vmPtr) ?? 0).toString(16)} status=${X.debug_status(vmPtr)}`);
        if (typeof X.debug_reg === "function") {
          const names = ["zero","ra","sp","gp","tp","t0","t1","t2","s0","s1","a0","a1","a2","a3","a4","a5","a6","a7","s2","s3","s4","s5","s6","s7","s8","s9","s10","s11","t3","t4","t5","t6"];
          const regs = names.map((n, i) => `${n}=0x${BigInt.asUintN(64, BigInt(X.debug_reg(vmPtr, i))).toString(16)}`);
          console.error(`[fault] regs: ${regs.join(" ")}`);
        }
      }
      break;
    }
    const status = X.debug_status(vmPtr);

    if (status === 3) {
      exitCode = X.vm_exit_code(vmPtr);
      if (X.debug_fault_pc(vmPtr) !== 0n && X.debug_fault_pc(vmPtr) !== 0) faulted = true;
      if (faulted && process.env.NANO_DEBUG_FAULT)
        console.error(`[fault] exit w/ fault_pc=0x${X.debug_fault_pc(vmPtr).toString(16)} exit=${exitCode}`);
      break;
    }
    if (status === 6) {
      // A parked stdin read/ppoll (only with seeded stdin) is fed from the
      // run.json buffer and retried in-VM — it never goes through the FS bridge.
      // Each feed makes progress (next chunk, else EOF) so it cannot hang.
      if (io.stdin && isStdinPark(X, dv, vmPtr)) {
        feedStdin(X, memory, vmPtr, io.stdin);
        X.vm_io_retry(vmPtr);
        continue;
      }
      const nr = serveFsRequest(fsh, memory, vmPtr, io);
      if (nr === -38) enosys = true;
      continue;
    }
    if (status === 7) {                       // EPOLL_BLOCKED → EINTR, keep going
      dv.setBigInt64(vmPtr + OFF_A0, -4n, true);
      dv.setInt32(vmPtr + OFF_STATUS, 0, true);
      continue;
    }
    if (status !== 0 && status !== 18) {
      faulted = true;
      if (process.env.NANO_DEBUG_FAULT)
        console.error(`[fault] unexpected status=${status} pc=0x${(X.debug_pc?.(vmPtr) ?? 0).toString(16)} fault_pc=0x${(X.debug_fault_pc?.(vmPtr) ?? 0).toString(16)}`);
      break;
    }
  }

  instructions = totalInsns() || instructions;
  const wallMs = Date.now() - t0;
  const peakRamMb = readPeakRamMb(dv, vmPtr);

  return verdict({
    loaded: true, exitCode, stdout: stdoutChunks, stderr: stderrChunks,
    faulted: faulted || aborted, enosys, syscalls, instructions, wallMs, peakRamMb, budgetExceeded,
  });
}

function verdict({ loaded, exitCode, stdout, stderr, faulted, enosys, syscalls, instructions, wallMs, peakRamMb, budgetExceeded = false }) {
  const stdoutBytes = concat(stdout);
  const stderrBytes = concat(stderr);
  if (process.env.NANO_DUMP_STDOUT) {
    process.stderr.write("---- stdout ----\n" + new TextDecoder().decode(stdoutBytes) + "\n---- end ----\n");
  }
  return {
    loaded,
    exitCode,
    stdoutSha256: sha256hex(stdoutBytes),
    faulted,
    enosys,
    syscalls: Object.fromEntries(Object.entries(syscalls).map(([k, v]) => [String(k), v])),
    instructions,
    wallMs,
    peakRamMb,
    budgetExceeded,
    // diagnostics (not part of the gate, handy in CI logs):
    stdoutBytes: stdoutBytes.length,
    stderrPreview: new TextDecoder().decode(stderrBytes.subarray(0, 2000)),
  };
}

// ---------------------------------------------------------------------------
// Stack / argv / env setup — ported from nano/test/run.mjs (preserves auxv).
// ---------------------------------------------------------------------------
function setupStack(dv, memory, ramPtr, vmPtr, RAM_SIZE, argv, envObj) {
  const enc = new TextEncoder();
  const mem = new Uint8Array(memory.buffer);
  const envVars = Object.entries(envObj).map(([k, v]) => `${k}=${v}`);

  let strGuest = RAM_SIZE - 4096 - 64;
  const argGuestAddrs = [];
  for (const arg of argv) {
    const bytes = enc.encode(arg + "\0");
    argGuestAddrs.push(strGuest);
    mem.set(bytes, ramPtr + strGuest);
    strGuest += bytes.length;
  }
  const envGuestAddrs = [];
  for (const e of envVars) {
    const bytes = enc.encode(e + "\0");
    envGuestAddrs.push(strGuest);
    mem.set(bytes, ramPtr + strGuest);
    strGuest += bytes.length;
  }

  const sp = Number(dv.getBigUint64(vmPtr + OFF_SP, true));
  const auxvStart = sp + 32;
  const auxvPairs = [];
  let auxOff = auxvStart;
  for (let i = 0; i < 16; i++) {
    const atype = Number(dv.getBigUint64(ramPtr + auxOff, true));
    const aval = dv.getBigUint64(ramPtr + auxOff + 8, true);
    auxvPairs.push([atype, aval]);
    auxOff += 16;
    if (atype === 0) break;
  }

  const argc = argv.length, envc = envGuestAddrs.length;
  const stackDataSize = 8 + (argc + 1) * 8 + (envc + 1) * 8 + auxvPairs.length * 16;
  const newSp = (sp - 512 - stackDataSize) & ~0xF;
  let pos = newSp;
  dv.setBigUint64(ramPtr + pos, BigInt(argc), true); pos += 8;
  for (const a of argGuestAddrs) { dv.setBigUint64(ramPtr + pos, BigInt(a), true); pos += 8; }
  dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8;
  for (const a of envGuestAddrs) { dv.setBigUint64(ramPtr + pos, BigInt(a), true); pos += 8; }
  dv.setBigUint64(ramPtr + pos, 0n, true); pos += 8;
  for (const [atype, aval] of auxvPairs) {
    dv.setBigUint64(ramPtr + pos, BigInt(atype), true); pos += 8;
    dv.setBigUint64(ramPtr + pos, aval, true); pos += 8;
  }
  dv.setBigUint64(vmPtr + OFF_SP, BigInt(newSp), true);
}

// ---------------------------------------------------------------------------
// VFS seed (subset of run.mjs's seed — the common files programs probe).
// ---------------------------------------------------------------------------
function seedFs(RAM_SIZE, RAM_MB) {
  const memfs = new MemFS();
  memfs.createDir("/bin");
  memfs.createDir("/dev");
  memfs.createFile("/dev/null", "");
  memfs.createDir("/etc");
  memfs.createFile("/etc/passwd", "root:x:0:0:root:/root:/bin/sh\n");
  memfs.createFile("/etc/group", "root:x:0:\n");
  memfs.createFile("/etc/hostname", "nanovm\n");
  memfs.createDir("/proc/self");
  memfs.createFile("/proc/cpuinfo", "processor\t: 0\nisa\t\t: rv64imafdc\nmmu\t\t: sv39\n");
  const totalPages = Math.floor(RAM_SIZE / 4096);
  const usedPages = Math.floor(totalPages * 0.3);
  memfs.createFile("/proc/self/statm", `${totalPages} ${usedPages} 0 ${Math.floor(usedPages / 2)} 0 ${Math.floor(usedPages / 2)} 0\n`);
  memfs.createFile("/proc/meminfo", `MemTotal:       ${RAM_MB * 1024} kB\nMemFree:        ${Math.floor(RAM_MB * 1024 * 0.8)} kB\n`);
  memfs.createDir("/root");
  memfs.createDir("/tmp");
  memfs.createDir("/usr");
  memfs.createDir("/usr/bin");
  memfs.createDir("/var");
  return memfs;
}

function mkParents(memfs, to) {
  const parts = to.split("/").filter(Boolean);
  let dir = "";
  for (let j = 0; j < parts.length - 1; j++) {
    dir += "/" + parts[j];
    try { memfs.createDir(dir); } catch { /* exists */ }
  }
}

function loadFixtures(memfs, load, recipeDir) {
  for (const item of load) {
    const data = readFileSync(resolve(recipeDir, item.from));
    mkParents(memfs, item.to);
    memfs.createFile(item.to, data);
  }
}

// Stage a whole directory tree into the guest FS (dir/<rel> → /<rel>), for
// multi-file apps like devenv where the entrypoint binary needs its node_modules
// tree present. Symlinks are skipped (mirrors the packager).
function loadTree(memfs, root) {
  let count = 0;
  const walk = (cur) => {
    for (const name of readdirSync(cur)) {
      const p = join(cur, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink?.()) continue;
      if (st.isDirectory()) { walk(p); continue; }
      if (st.isFile()) {
        const to = "/" + relative(root, p);
        mkParents(memfs, to);
        memfs.createFile(to, readFileSync(p));
        count++;
      }
    }
  };
  walk(root);
  console.error(`[conformance] staged ${count} tree file(s) from ${root}`);
}

// ---------------------------------------------------------------------------
// Deterministic I/O fixtures (M1 stdin + B3 net record/replay).
// ---------------------------------------------------------------------------

// Build the seeded-stdin buffer from run.json "stdin" (a string or an array of
// string/byte chunks). Returns { buf, pos } or null when no stdin is declared.
export function buildStdin(spec) {
  if (spec == null) return null;
  const enc = new TextEncoder();
  let buf;
  if (typeof spec === "string") buf = enc.encode(spec);
  else if (Array.isArray(spec)) buf = concat(spec.map((c) => (typeof c === "string" ? enc.encode(c) : Uint8Array.from(c))));
  else return null;
  return { buf, pos: 0, scratch: 0, scratchCap: 0 };
}

// Is the current FS_PENDING a parked stdin read/ppoll (vs. a real FS request)?
function isStdinPark(X, dv, vmPtr) {
  const reqPtr = X.vm_fs_request_ptr(vmPtr);
  const sysnr = dv.getInt32(reqPtr, true);
  if (sysnr === SYS_PPOLL) return true;            // ppoll only parks for stdin
  if (sysnr !== SYS_READ) return false;
  const pfd = dv.getInt32(reqPtr + L_RQ.fd, true);
  if (pfd < 0 || pfd >= MAX_FDS) return false;
  return dv.getInt32(vmPtr + FD_TABLE_OFF + pfd * FD_ENTRY_SIZE, true) === FD_TYPE_STDIN;
}

// Push the next stdin chunk into the guest tty ring (via a malloc'd linear-memory
// scratch buffer), or signal EOF once drained. Always makes forward progress so a
// parked stdin op completes on the following vm_io_retry. Re-signalling EOF on
// every drained call is intentional: it guarantees a re-polling guest can't park
// forever after end-of-input.
function feedStdin(X, memory, vmPtr, sin) {
  if (sin.pos < sin.buf.length) {
    const n = Math.min(STDIN_CHUNK, sin.buf.length - sin.pos);
    if (!sin.scratch || sin.scratchCap < n) {
      sin.scratch = X.malloc(Math.max(n, STDIN_CHUNK));
      sin.scratchCap = Math.max(n, STDIN_CHUNK);
    }
    new Uint8Array(memory.buffer).set(sin.buf.subarray(sin.pos, sin.pos + n), sin.scratch);
    X.vm_stdin_push(vmPtr, sin.scratch, n);
    sin.pos += n;
  } else if (typeof X.vm_stdin_eof === "function") {
    X.vm_stdin_eof(vmPtr);
  }
}

// Build the NET record/replay state from run.json "net" (array of {url, response}).
// `response` paths resolve relative to the recipe's test/ dir (like loadFixtures).
// Returns { map, req, resp, pos } or null when no net fixtures are declared.
export function buildNetState(netSpec, testDir) {
  if (!Array.isArray(netSpec) || netSpec.length === 0) return null;
  const map = new Map();
  for (const item of netSpec) {
    if (!item || !item.url || !item.response) continue;
    map.set(String(item.url), resolve(testDir, item.response));
  }
  return { map, req: [], resp: null, pos: 0 };
}

const NET_HTTP_PREFIX = "HTTP/1.1 ";

// Turn an accumulated guest request into the bytes the guest reads back. Parses
// the request's first line ("METHOD URL ...") for the URL, looks it up in the
// fixture map (exact match, then a "*" catch-all), loads the fixture, and frames
// it as an HTTP/1.1 response. A fixture already starting with "HTTP/1.1 " is
// served verbatim; otherwise it is the raw body wrapped in a synthetic 200. An
// unmatched url yields a deterministic 404 so the golden stays stable.
export function buildNetResponse(reqBytes, net) {
  const text = new TextDecoder().decode(reqBytes);
  const sep = text.indexOf("\n\n");
  const head = sep >= 0 ? text.slice(0, sep) : text;
  const firstLine = (head.split("\n")[0] || "").replace(/\r$/, "").trim();
  const parts = firstLine.split(/\s+/).filter(Boolean);
  let url = "";
  if (parts.length >= 2) url = parts[1];
  else if (parts.length === 1 && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(parts[0])) url = parts[0];

  let fixturePath = net.map.get(url) || net.map.get("*");
  if (!fixturePath) {
    const body = new TextEncoder().encode(`nano-net: no fixture for ${url || "(no url)"}\n`);
    return frameHttp(404, "Not Found", body);
  }
  const body = new Uint8Array(readFileSync(fixturePath));
  if (startsWithAscii(body, NET_HTTP_PREFIX)) return body; // pre-framed fixture
  return frameHttp(200, "OK", body);
}

function frameHttp(status, statusText, body) {
  const head = new TextEncoder().encode(`HTTP/1.1 ${status} ${statusText}\r\ncontent-length: ${body.length}\r\n\r\n`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

function startsWithAscii(bytes, str) {
  if (bytes.length < str.length) return false;
  for (let i = 0; i < str.length; i++) if (bytes[i] !== str.charCodeAt(i)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// FS dispatch: nano's single-process dispatcher (vendored), except the NET
// record/replay device. Returns -38 when the request reached ENOSYS, else its
// syscall number.
function serveFsRequest(fsh, memory, vmPtr, io) {
  if (io && io.net) {
    const nr = serveNet(fsh, memory, vmPtr, io.net);
    if (nr !== null) return nr;
  }
  const nr = fsh.processFsRequest();
  const a0 = Number(new DataView(memory.buffer).getBigInt64(vmPtr + OFF_A0, true));
  return a0 === -38 ? -38 : nr;
}

// ---- NET record/replay sentinel (B3): nano's /dev/__net__, replayed ----
// Guest openat("/dev/__net__") gets a sentinel fd (host_fd NET_FD); it WRITES
// a request ("METHOD URL\nHeader: v\n\nbody"), then READS back an HTTP/1.1
// response replayed from the recipe's net fixtures. Request/response state is
// kept at run level (`net`) so the two-open "printf >dev; read <dev" pattern
// works as well as a single-fd RDWR shim. Only active when run.json declares
// "net", so non-NET recipes are completely unaffected. null: not a NET request.
function serveNet(fsh, memory, vmPtr, net) {
  const dv = new DataView(memory.buffer);
  const { syscallNr, gfd, arg1, bufPtr, bufLen, path } = fsh.request();
  const done = (r) => {
    fsh.setA0(dv, r);
    dv.setInt32(vmPtr + OFF_STATUS, 0, true);
    return syscallNr;
  };
  if (syscallNr === SYS_OPENAT && path === "/dev/__net__") {
    const ng = fsh.fdAlloc(dv);
    if (ng >= 0) fsh.fdWrite(dv, ng, FD_TYPE_FILE, NET_FD, 0, 0);
    return done(ng);
  }
  if (gfd < 0 || gfd >= MAX_FDS) return null;
  const fe = fsh.fdRead(dv, gfd);
  if (fe.fd_type !== FD_TYPE_FILE || fe.host_fd !== NET_FD) return null;
  switch (syscallNr) {
    case SYS_WRITE: {
      const count = bufLen || arg1;
      // A fresh write after a completed cycle starts a new request.
      if (net.resp !== null && net.req.length === 0) { net.resp = null; net.pos = 0; }
      net.req.push(new Uint8Array(memory.buffer, fsh.ramPtr + bufPtr, count).slice());
      return done(count);
    }
    case SYS_READ: {
      if (net.resp === null) { net.resp = buildNetResponse(concat(net.req), net); net.req = []; net.pos = 0; }
      const n = Math.min(bufLen || arg1, net.resp.length - net.pos);
      if (n > 0) {
        new Uint8Array(memory.buffer, fsh.ramPtr + bufPtr, n).set(net.resp.subarray(net.pos, net.pos + n));
        net.pos += n;
      }
      return done(Math.max(n, 0));
    }
    case SYS_CLOSE: {
      fsh.fdClear(dv, gfd);
      // Request written then closed without a read (printf>; read pattern):
      // build the response now so the next open+read serves it.
      if (net.req.length && net.resp === null) { net.resp = buildNetResponse(concat(net.req), net); net.req = []; net.pos = 0; }
      return done(0);
    }
    case SYS_FSTAT: {
      const phys = fsh.ramPtr + (arg1 >>> 0);
      new Uint8Array(memory.buffer, phys, 128).fill(0);
      const sdv = new DataView(memory.buffer, phys, 128);
      sdv.setUint32(16, 0o100644, true); sdv.setUint32(20, 1, true); sdv.setInt32(56, 4096, true);
      return done(0);
    }
    case SYS_LSEEK: return done(0);
    default: return done(-22); // EINVAL for unsupported ops on the net device
  }
}

function readPeakRamMb(dv, vmPtr) {
  // Best-effort: heap bytes grown via brk. Informational only (gate uses
  // instruction/wall budgets, not RAM).
  try {
    const start = dv.getBigUint64(vmPtr + OFF_BRK_START, true);
    const cur = dv.getBigUint64(vmPtr + OFF_BRK_CURRENT, true);
    const bytes = cur > start ? Number(cur - start) : 0;
    return Math.ceil(bytes / (1024 * 1024));
  } catch { return 0; }
}

// ---------------------------------------------------------------------------
function concat(chunks) {
  let len = 0; for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}
function sha256hex(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

// ===========================================================================
// CLI
// ===========================================================================
async function main() {
  const argv = process.argv.slice(2);
  const getOpt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  // First positional that isn't a flag or a flag's value.
  const valueFlags = new Set(["--recipe", "--report", "--merge", "--tree"]);
  let elfPath;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) { if (valueFlags.has(argv[i])) i++; continue; }
    elfPath = argv[i]; break;
  }
  const recipeDir = resolve(getOpt("--recipe") || ".");
  const treeDir = getOpt("--tree") ? resolve(getOpt("--tree")) : undefined;
  const reportPath = getOpt("--report");
  const mergePath = getOpt("--merge");
  const isTrace = argv.includes("--trace") || !!mergePath;

  if (!elfPath || !existsSync(elfPath)) { console.error("usage: nano-conformance.mjs <elf> --recipe <dir> [--report f | --trace --merge f]"); process.exit(2); }

  const wasmPath = process.env.NANOVM_WASM;
  if (!wasmPath || !existsSync(wasmPath)) { console.error(`NANOVM_WASM not set or missing: ${wasmPath}`); process.exit(2); }

  const runJsonPath = resolve(recipeDir, "test/run.json");
  const run = JSON.parse(readFileSync(runJsonPath, "utf8"));
  const elf = new Uint8Array(readFileSync(elfPath));

  const v = await runPass({ wasmPath, elf, run, recipeDir, treeDir });

  if (mergePath) {
    // Trace pass: keep the plain verdict authoritative for everything except the
    // syscall map, which only the trace build can produce.
    const base = JSON.parse(readFileSync(mergePath, "utf8"));
    base.syscalls = v.syscalls;
    base.traceExitCode = v.exitCode;             // sanity: should match plain run
    base.traceStdoutSha256 = v.stdoutSha256;
    writeFileSync(mergePath, JSON.stringify(base, null, 2) + "\n");
    console.error(`[conformance] merged ${Object.keys(v.syscalls).length} syscalls into ${mergePath}`);
  } else if (reportPath) {
    writeFileSync(reportPath, JSON.stringify(v, null, 2) + "\n");
    console.error(`[conformance] wrote ${reportPath} (loaded=${v.loaded} exit=${v.exitCode} faulted=${v.faulted} insns=${v.instructions})`);
  } else {
    process.stdout.write(JSON.stringify(v, null, 2) + "\n");
  }
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
