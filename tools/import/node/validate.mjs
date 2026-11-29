// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Gate G1 — artifact validation, on the bytes. Never trusts a file name, a
// compiler flag or the builder's report.
//
//   validateElf(bytes)            static RV64GC Linux ELF (ADR-0001)
//   validateWasm(bytes, wasiAbi)  wasm32-wasip1 command module whose imports
//                                 are all provided by the pinned wasm runner
//
// Both are pure JS, so they behave the same on any host and inside the
// qualifier image. validateElf applies the same rules as tools/validate-elf.sh
// (which needs `file` + `readelf`), plus ELF-header checks that script leaves
// to `file`.

const EM_RISCV = 243;
const PT_DYNAMIC = 2, PT_INTERP = 3;
const DT_NULL = 0, DT_NEEDED = 1;
const ET_EXEC = 2, ET_DYN = 3;
const EF_RISCV_RVE = 0x8, EF_RISCV_FLOAT_ABI = 0x6, EF_RISCV_FLOAT_ABI_DOUBLE = 0x4;
const SHT_RISCV_ATTRIBUTES = 0x70000003;

// Extensions that RV64GC implies, and sub-extensions that only name a subset of them.
const BASELINE_EXT = new Set(["i", "m", "a", "f", "d", "c", "zicsr", "zifencei", "zmmul", "zaamo", "zalrsc", "zca", "zcd"]);

const fail = (reason) => ({ ok: false, reason });

/** @returns {{ok:true, details:object, warnings:string[]} | {ok:false, reason:string}} */
export function validateElf(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 64 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return fail("not an ELF file");
  if (b[4] !== 2) return fail("not a 64-bit ELF");
  if (b[5] !== 1) return fail("not little-endian");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (o) => dv.getUint16(o, true), u32 = (o) => dv.getUint32(o, true);
  const u64 = (o) => { const v = dv.getBigUint64(o, true); if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("offset out of range"); return Number(v); };
  try {
    const type = u16(16), machine = u16(18);
    if (machine !== EM_RISCV) return fail(`not a RISC-V ELF (e_machine ${machine})`);
    if (type !== ET_EXEC && type !== ET_DYN) return fail(`not an executable (e_type ${type})`);
    const flags = u32(48);
    if (flags & EF_RISCV_RVE) return fail("uses the RV32E/RV64E base (unsupported)");
    if ((flags & EF_RISCV_FLOAT_ABI) !== EF_RISCV_FLOAT_ABI_DOUBLE) return fail("not the double-float (lp64d) ABI");
    const phoff = u64(32), phentsize = u16(54), phnum = u16(56);
    if (phnum === 0) return fail("no program headers");
    if (phentsize < 56 || phoff + phnum * phentsize > b.length) return fail("program header table out of bounds");

    let hasDynamic = false;
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      const pType = u32(o);
      if (pType === PT_INTERP) return fail("has PT_INTERP (requests a dynamic loader)");
      if (pType === PT_DYNAMIC) {
        hasDynamic = true;
        const off = u64(o + 8), filesz = u64(o + 32);
        if (off + filesz > b.length) return fail("PT_DYNAMIC out of bounds");
        for (let d = off; d + 16 <= off + filesz; d += 16) {
          const tag = u64(d);
          if (tag === DT_NULL) break;
          if (tag === DT_NEEDED) return fail("has DT_NEEDED (depends on shared libraries)");
        }
      }
    }
    // ET_DYN without an interpreter and without needed libraries is static-PIE.
    const linkage = type === ET_DYN ? "static-pie" : "static";
    if (type === ET_EXEC && hasDynamic) { /* static with a dynamic section but no deps: tolerated */ }

    // .riscv.attributes arch string: reject the vector extension (as
    // validate-elf.sh does); report other non-baseline extensions.
    const warnings = [];
    let arch = null;
    const shoff = u64(40), shentsize = u16(58), shnum = u16(60);
    if (shoff && shentsize >= 64 && shoff + shnum * shentsize <= b.length) {
      for (let i = 0; i < shnum; i++) {
        const o = shoff + i * shentsize;
        if (u32(o + 4) !== SHT_RISCV_ATTRIBUTES) continue;
        const off = u64(o + 24), size = u64(o + 32);
        if (off + size > b.length) break;
        const text = new TextDecoder("latin1").decode(b.subarray(off, off + size));
        const m = /rv(32|64)[a-z0-9_]+/.exec(text);
        if (m) arch = m[0];
        break;
      }
    }
    if (arch) {
      if (!arch.startsWith("rv64")) return fail(`not an RV64 arch string (${arch})`);
      const exts = [];
      const parts = arch.slice(4).split("_");
      // first part may hold several single-letter extensions: "i2p1" or "imafdc"
      const first = parts.shift() || "";
      for (const m of first.matchAll(/([a-z])(\d+p\d+)?/g)) exts.push(m[1]);
      for (const p of parts) { const m = /^([a-z]+?)(\d+p\d+)?$/.exec(p); if (m) exts.push(m[1]); }
      if (exts.includes("v")) return fail("uses an unsupported RISC-V extension (v)");
      const extra = exts.filter((e) => !BASELINE_EXT.has(e));
      if (extra.length) warnings.push(`arch attributes advertise non-baseline extensions: ${extra.join(", ")}`);
    }
    return { ok: true, details: { linkage, arch, eflags: flags }, warnings };
  } catch (e) {
    return fail(`malformed ELF (${e.message})`);
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {{module:string, functions:string[], stubbed?:string[]}} wasi  runner ABI from nano-runtime.lock.json
 */
export function validateWasm(bytes, wasi) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 8 || b[0] !== 0x00 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return fail("not a WebAssembly module");
  // version 1 = core module; 0x0d (layer 1) = component model, which the wasm runner does not load
  if (!(b[4] === 1 && b[5] === 0 && b[6] === 0 && b[7] === 0)) return fail("not a core wasm module (component-model binaries are unsupported)");
  let mod;
  try { mod = new WebAssembly.Module(b); } catch (e) { return fail(`does not compile as a wasm module (${String(e.message).slice(0, 160)})`); }
  const imports = WebAssembly.Module.imports(mod);
  const exports = WebAssembly.Module.exports(mod);
  const allowed = new Set(wasi.functions);
  const foreign = [];
  for (const i of imports) {
    if (i.kind !== "function") { foreign.push(`${i.module}.${i.name} (${i.kind})`); continue; }
    if (i.module !== wasi.module || !allowed.has(i.name)) foreign.push(`${i.module}.${i.name}`);
  }
  if (foreign.length) return fail(`imports outside the wasm runner ABI: ${foreign.slice(0, 8).join(", ")}${foreign.length > 8 ? ` (+${foreign.length - 8} more)` : ""}`);
  if (!exports.some((e) => e.name === "_start" && e.kind === "function")) return fail("no _start export (not a WASI command module)");
  if (!exports.some((e) => e.name === "memory" && e.kind === "memory")) return fail("no exported memory");
  const used = imports.map((i) => i.name).sort();
  const stubbed = used.filter((n) => (wasi.stubbed || []).includes(n));
  const warnings = stubbed.length ? [`imports functions the runner only stubs (ENOSYS/ENOTSUP): ${stubbed.join(", ")}`] : [];
  return { ok: true, details: { imports: used }, warnings };
}

/** Dispatch on the attempt's kind. */
export function validateArtifact(bytes, kind, runtimeRelease) {
  if (kind === "elf-app") return validateElf(bytes);
  if (kind === "wasm-app") {
    if (!runtimeRelease?.wasi) return fail("the pinned runtime release records no wasm ABI (nano-runtime.lock.json)");
    return validateWasm(bytes, runtimeRelease.wasi);
  }
  return fail(`no validator for kind ${kind}`);
}
