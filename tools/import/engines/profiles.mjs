// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Engine profiles: what each userland.run engine provides, per pinned runtime.
// The feasibility triage (core/triage/) compares what an app needs with what an
// engine provides BEFORE any container is started.
//
// This is reviewed data. Every entry names its basis:
//   measured  — observed by the factory or the conformance pipeline
//   source    — read from the runtime's source at the version given
//   policy    — a factory decision (ADR), not an engine limit
// A profile exists per runtime version; tools/import/engines/check.mjs fails CI
// when the pinned runtime (tools/nano-runtime.lock.json, the SDK in
// package-lock.json) has no profile, so a pin bump forces a re-review.
//
// status: "ok" | "limited" | "missing"
// Portable: no node: imports (runs in the Worker).

/** Capability vocabulary shared by profiles, evidence and knowledge rules. */
export const CAPABILITIES = {
  "exec.static-elf": "run a statically linked RV64GC Linux ELF",
  "exec.dynamic-elf": "run a dynamically linked ELF (PT_INTERP)",
  "exec.wasip1": "run a wasm32-wasip1 command module",
  "exec.wasip2": "run a WASI preview2 component",
  "mmap.reserve-large": "reserve large, sparse address ranges (e.g. Go's heap arena)",
  "mmap.file": "memory-map files",
  "threads.parallel": "run OS threads",
  "process.spawn": "start child processes",
  "net.listen": "listen for connections",
  "net.outbound": "open outbound network connections",
  "net.unix-socket": "AF_UNIX sockets",
  "tty.termios": "terminal modes (termios ioctls, raw mode, window size)",
  "signals": "POSIX signal delivery",
  "native-addon": "load native (.node) addons",
  "std.unix": "Unix-only standard library APIs (Rust std::os::unix, Unix extension traits)",
  "cli-contract": "a defined argv/stdin/stdout/exit-code contract for command-line apps",
};

const RISCV_0_3_0 = {
  engine: "riscv", runtime: "nano", version: "0.3.0",
  target: "riscv64gc-linux-musl", kind: "elf-app",
  caps: {
    "exec.static-elf": { status: "ok", basis: "measured", detail: "static and static-PIE RV64GC ELF (2026-11-28 baseline)" },
    "exec.dynamic-elf": { status: "missing", basis: "policy", detail: "ADR-0001: the factory ships static binaries only" },
    "std.unix": { status: "ok", basis: "measured", detail: "a Linux target: std::os::unix is available" },
    "mmap.reserve-large": { status: "missing", basis: "measured", detail: "a guest address is an offset into guest RAM (at most 2 GB), so a reservation beyond RAM fails; Go's runtime aborts reserving its heap arena ('cannot map pages in arena address space', nano 0.1.0 and 0.3.0)" },
    "mmap.file": { status: "limited", basis: "source", detail: "private file mappings work; MAP_SHARED writes are not written back to the file (syscall.rs, read at v0.6.0)" },
    "threads.parallel": { status: "limited", basis: "source", detail: "CLONE_VM threads are cooperative (at most 16) and switch only at syscalls; futex supports WAIT/WAKE/REQUEUE only (read at v0.6.0)" },
    "process.spawn": { status: "ok", basis: "measured", detail: "fork/vfork/execve (BusyBox shell pipelines)" },
    "net.listen": { status: "limited", basis: "source", detail: "AF_INET listeners are reachable from inside the guest only" },
    "net.outbound": { status: "limited", basis: "source", detail: "HTTP(S) only, through the host fetch bridge (/dev/__net__); connect() to an internet address is refused" },
    "net.unix-socket": { status: "missing", basis: "source", detail: "socket(AF_UNIX) returns EAFNOSUPPORT" },
    "tty.termios": { status: "ok", basis: "measured", detail: "the guest has a terminal (nano's stdout is a tty)" },
    "signals": { status: "ok", basis: "source", detail: "rt_sig* with real signal frames; delivered at syscalls" },
  },
};

// nano 1.0.0-rc.4 (the elf pin from 2026-12-03). What changed since 0.3.0 was
// read from nano's source at the v1.0.0-rc.4 tag; exec.static-elf is measured.
const RISCV_1_0_0_RC_4 = {
  engine: "riscv", runtime: "nano", version: "1.0.0-rc.4",
  target: "riscv64gc-linux-musl", kind: "elf-app",
  caps: {
    "exec.static-elf": { status: "ok", basis: "measured", detail: "static and static-PIE RV64GC ELF; every catalog recipe passes conformance on rc.4 (2026-12-03)" },
    "exec.dynamic-elf": { status: "missing", basis: "policy", detail: "ADR-0001: the factory ships static binaries only (nano itself loads PT_INTERP images since 0.6.0)" },
    "std.unix": { status: "ok", basis: "measured", detail: "a Linux target: std::os::unix is available" },
    "mmap.reserve-large": { status: "missing", basis: "source", detail: "a guest address is still an offset into guest RAM (at most 2 GB), so a reservation beyond RAM fails (Go's heap arena; mem.rs at v1.0.0-rc.4)" },
    "mmap.file": { status: "limited", basis: "source", detail: "private and shared file mappings; MAP_SHARED stores reach the file at msync, munmap, exec and exit, not immediately (shared-maps.mjs at v1.0.0-rc.4)" },
    "threads.parallel": { status: "limited", basis: "source", detail: "CLONE_VM threads are cooperative (at most 16; switch at syscalls and slice boundaries); futex has WAIT/WAKE/REQUEUE/CMP_REQUEUE/WAKE_OP/BITSET. Forked processes run in parallel Workers (syscall.rs at v1.0.0-rc.4)" },
    "process.spawn": { status: "ok", basis: "source", detail: "fork/vfork/execve, each process its own wasm instance; process groups and job control (v1.0.0-rc.4)" },
    "net.listen": { status: "limited", basis: "source", detail: "AF_INET listeners are reachable from inside the guest (and the host's injected connections) only" },
    "net.outbound": { status: "limited", basis: "source", detail: "HTTP(S) only, through the host fetch bridge (/dev/__net__); connect() reaches guest listeners only (ECONNREFUSED otherwise)" },
    "net.unix-socket": { status: "limited", basis: "source", detail: "socketpair(AF_UNIX, SOCK_STREAM) works; socket(AF_UNIX) (a named socket) returns EAFNOSUPPORT (syscall.rs at v1.0.0-rc.4)" },
    "tty.termios": { status: "ok", basis: "measured", detail: "the guest has a terminal (nano's stdout is a tty)" },
    "signals": { status: "ok", basis: "source", detail: "real signal frames, delivered at syscalls and slice boundaries; faults raise SIGSEGV/SIGILL with siginfo; POSIX timers (v1.0.0-rc.4)" },
  },
};

const WASM_0_3_0 = {
  engine: "wasm", runtime: "nano", version: "0.3.0",
  target: "wasm32-wasip1", kind: "wasm-app",
  caps: {
    "exec.wasip1": { status: "ok", basis: "measured", detail: "wasi_snapshot_preview1: 44 functions recorded in nano-runtime.lock.json, 3 stubbed" },
    "exec.wasip2": { status: "missing", basis: "source", detail: "no preview2 / component model" },
    "std.unix": { status: "missing", basis: "measured", detail: "std::os::unix does not exist on wasm32-wasip1, so code using it does not compile (fend 1.5.8, 2026-11-28)" },
    "mmap.reserve-large": { status: "ok", basis: "source", detail: "not applicable: linear memory" },
    "mmap.file": { status: "missing", basis: "source", detail: "WASI preview1 has no mmap" },
    "threads.parallel": { status: "missing", basis: "source", detail: "wasm32-wasip1 has no threads (wasi-threads only for modules importing a shared env memory)" },
    "process.spawn": { status: "missing", basis: "source", detail: "WASI preview1 cannot start processes" },
    "net.listen": { status: "missing", basis: "source", detail: "sock_accept is a stub" },
    "net.outbound": { status: "missing", basis: "source", detail: "no socket creation in preview1" },
    "net.unix-socket": { status: "missing", basis: "source", detail: "no sockets" },
    "tty.termios": { status: "limited", basis: "measured", detail: "stdio reports a character device (isatty is true) but there is no termios, raw mode or window size" },
    "signals": { status: "missing", basis: "source", detail: "proc_raise is a stub; no signal delivery" },
  },
};

// nodert as vendored by @userland-run/nano-sdk 0.3.0 (Node v25.4.0 libraries),
// read from dist/vendor/runners/node/src/boot/boot.mjs.
const NODE_SDK_0_3_0 = {
  engine: "node", runtime: "nano-sdk", version: "0.3.0",
  target: "nodejs", kind: "node-app",
  node: "25.4.0",
  caps: {
    "native-addon": { status: "missing", basis: "source", detail: "no dlopen; the resolver never loads .node files" },
    "threads.parallel": { status: "limited", basis: "source", detail: "worker_threads runs a nested nodert worker; messages are JSON only" },
    "process.spawn": { status: "ok", basis: "source", detail: "child_process through the kernel router" },
    "net.listen": { status: "limited", basis: "source", detail: "net listens on loopback only" },
    "net.outbound": { status: "limited", basis: "source", detail: "http/https outbound through the host fetch bridge; tls is plain net, dns echoes names, dgram is a no-op" },
    "net.unix-socket": { status: "missing", basis: "source", detail: "no pipe_wrap binding" },
    "tty.termios": { status: "limited", basis: "source", detail: "no raw mode" },
    "signals": { status: "limited", basis: "source", detail: "process.on('SIGINT') only from the host" },
    "cli-contract": { status: "ok", basis: "source", detail: "argv, stdio and exit code as in Node" },
  },
  // Built-in modules: ok = shimmed or upstream lib runs; limited = loads, partial
  // behaviour; missing = throws on use.
  builtins: {
    ok: ["assert", "buffer", "child_process", "console", "constants", "events", "fs", "fs/promises", "module", "os", "path", "path/posix", "path/win32", "process", "punycode", "querystring", "readline", "readline/promises", "stream", "stream/promises", "stream/web", "string_decoder", "timers", "timers/promises", "url", "util", "util/types", "zlib", "async_hooks", "diagnostics_channel", "perf_hooks", "events"],
    limited: { crypto: "hashes (sha1/256/384/512, md5), HMAC, random, timingSafeEqual, webcrypto; no ciphers, signing, keys, pbkdf2 or scrypt", net: "loopback only", http: "lean HTTP/1.1; outbound through the fetch bridge; no chunked request bodies", https: "as http; TLS is done host-side", tls: "plain net, no certificates", dns: "localhost and literals only; other names are echoed", dgram: "send is a no-op", worker_threads: "JSON messages only", vm: "with() sandbox, not a separate context", sqlite: "backed by the duckdb service" },
    missing: { http2: "throws ERR_NODE_HOST_UNSUPPORTED", inspector: "not available", cluster: "no IPC fork", wasi: "not provided", v8: "no heap introspection", repl: "no interactive terminal", trace_events: "not provided" },
  },
  // Individual functions of supported modules that are absent (boot/fs.mjs at
  // SDK 0.3.0 exports sync/callback/promise file ops but no streams).
  // Measured 2026-11-30: json5 2.2.3's CLI fails with "fs.createReadStream is not a function".
  apis: {
    missing: {
      "fs.createReadStream": "no file streams", "fs.createWriteStream": "no file streams",
      "fs.ReadStream": "no file streams", "fs.WriteStream": "no file streams",
      "fs.accessSync": "not exported", "fs.mkdtemp": "not exported", "fs.mkdtempSync": "not exported",
      "fs.cp": "not exported", "fs.cpSync": "not exported", "fs.opendir": "not exported", "fs.opendirSync": "not exported",
      "fs.utimes": "not exported", "fs.utimesSync": "not exported", "fs.chown": "not exported", "fs.chownSync": "not exported",
    },
  },
};

// The RISC-V node ELF (real Node.js, from the nano v0.1.0 `node` asset) running
// on the RISC-V runner: what existing recipes with `runner = "node"` use.
const RISCV_NODE_0_1_0 = {
  engine: "riscv-node", runtime: "nano-node-elf", version: "0.1.0",
  target: "riscv64gc-linux-musl", kind: "elf-app", multifile: true,
  caps: {
    ...Object.fromEntries(Object.entries(RISCV_0_3_0.caps).filter(([k]) => !k.startsWith("exec."))),
    "native-addon": { status: "missing", basis: "policy", detail: "an addon would have to be cross-built for riscv64 musl; the factory does not build addons" },
    "cli-contract": { status: "ok", basis: "measured", detail: "typescript, prettier and eslint recipes" },
  },
  builtins: { all: "ok" },
};

// Boa as used by the catalog harness (tools/capture-verdict.mjs: scripting
// with an `expose` bridge). No Node APIs.
const BOA_SDK_0_3_0 = {
  engine: "boa", runtime: "nano-sdk", version: "0.3.0",
  target: "javascript", kind: "boa-app",
  caps: {
    "native-addon": { status: "missing", basis: "source", detail: "pure JavaScript only" },
    "threads.parallel": { status: "missing", basis: "source", detail: "no workers" },
    "process.spawn": { status: "limited", basis: "source", detail: "only through an exposed run() capability" },
    "net.listen": { status: "missing", basis: "source", detail: "no sockets" },
    "net.outbound": { status: "missing", basis: "source", detail: "no network unless the host exposes one" },
    "cli-contract": { status: "missing", basis: "measured", detail: "no argv/stdin/exit-code convention: the catalog harness ignores argv and fixtures and always reports exit 0 (capture-verdict.mjs). Needs an ADR before CLI apps can target boa." },
  },
  builtins: { all: "missing" },
};

// nano 1.0.0-rc.5 (2026-12-06): rc.4's guest capabilities. rc.5 changed only the
// host's snapshot restore (page permissions) and the virtual server after a
// cancelled run, neither of which an elf-app's feasibility depends on.
const RISCV_1_0_0_RC_5 = { ...RISCV_1_0_0_RC_4, version: "1.0.0-rc.5" };

export const PROFILES = [RISCV_0_3_0, RISCV_1_0_0_RC_4, RISCV_1_0_0_RC_5, WASM_0_3_0, NODE_SDK_0_3_0, RISCV_NODE_0_1_0, BOA_SDK_0_3_0];

/** Engines an app of each ecosystem can target, in cost order (cheapest first). */
export const ENGINES_BY_ECOSYSTEM = {
  rust: ["wasm", "riscv"],
  go: ["wasm", "riscv"],
  npm: ["node", "riscv-node", "boa"],
};

/**
 * Profiles for the pinned runtimes.
 * @param {object} runtime  { elf, wasm, sdk, nodeElf }  (versions)
 * @returns {Record<string, object>} engine → profile
 */
export function profilesFor(runtime) {
  const want = { riscv: ["nano", runtime.elf], wasm: ["nano", runtime.wasm], node: ["nano-sdk", runtime.sdk], boa: ["nano-sdk", runtime.sdk], "riscv-node": ["nano-node-elf", runtime.nodeElf] };
  const out = {};
  for (const [engine, [rt, version]] of Object.entries(want)) {
    const p = PROFILES.find((x) => x.engine === engine && x.runtime === rt && x.version === version);
    if (p) out[engine] = p;
  }
  return out;
}

/** The runtime version each engine runs on, from nano-runtime.lock.json. */
export function runtimeVersionsOf(lock) {
  return { riscv: lock.elf, wasm: lock.wasm, node: lock.sdk, boa: lock.sdk, "riscv-node": lock.nodeElf };
}

/** Status of a node builtin on an engine profile: "ok" | "limited" | "missing" | "unknown". */
export function builtinStatus(profile, name) {
  const b = profile?.builtins;
  if (!b) return "unknown";
  if (b.all) return b.all;
  const m = name.replace(/^node:/, "");
  if (b.ok?.includes(m)) return "ok";
  if (b.limited && m in b.limited) return "limited";
  if (b.missing && m in b.missing) return "missing";
  return "unknown";
}
