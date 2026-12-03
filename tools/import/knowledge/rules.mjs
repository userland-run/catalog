// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Knowledge base: what earlier imports proved about specific packages. Reviewed
// data (ADR-0009, ADR-0018). The triage applies a rule when the app, or a
// package in its dependency graph, matches it — before any container starts.
//
//   ecosystem   "go" | "rust" | "npm"
//   package     Go module path, crate name or npm name
//   versions    "*" or a list of exact versions (no ranges until a rule has
//               evidence for more than one version)
//   scope       "app" (the imported app itself) | "dependency" (anywhere in its graph)
//   engine      the engine it applies to
//   effect      "blocked" (do not build) | "risky" (build, but expect trouble)
//   reason      what goes wrong, in one sentence
//   unblockedBy what would change the answer
//   evidence    where it was observed
//
// Rules learned automatically from failures live in D1 (knowledge_learned) and
// only cover the exact app version, engine, toolchain and runtime they came from;
// broader rules land here by reviewed pull request.
// Portable: no node: imports.

const BASELINE = "specs/factory/results/2026-11-28-local-baseline.md";

export const RULES = [
  {
    id: "go-wasip1-fatih-color-1.7.0", ecosystem: "go", package: "github.com/fatih/color", versions: ["v1.7.0"], scope: "dependency",
    engine: "wasm", effect: "blocked",
    reason: "fatih/color v1.7.0 has no wasip1 implementation (terminal detection only for other OSes), so the build fails with 'undefined:'",
    unblockedBy: { kind: "dependency", detail: "a newer fatih/color in the app's go.mod" },
    evidence: [{ app: "gron 0.7.1", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "go-wasip1-atotto-clipboard", ecosystem: "go", package: "github.com/atotto/clipboard", versions: "*", scope: "dependency",
    engine: "wasm", effect: "blocked",
    reason: "atotto/clipboard has no wasip1 implementation, so the build fails with 'undefined:'",
    unblockedBy: { kind: "dependency", detail: "upstream drops or build-tags the clipboard dependency" },
    evidence: [{ app: "dasel 3.11.1", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "go-wasip1-mitchellh-go-ps", ecosystem: "go", package: "github.com/mitchellh/go-ps", versions: "*", scope: "dependency",
    engine: "wasm", effect: "blocked",
    reason: "mitchellh/go-ps (process listing) has no wasip1 implementation, so the build fails with 'undefined:'",
    unblockedBy: { kind: "dependency", detail: "upstream drops or build-tags the go-ps dependency" },
    evidence: [{ app: "dyff 1.12.0", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "go-wasm-miller-function-size", ecosystem: "go", package: "github.com/johnkerl/miller/v6", versions: ["v6.19.0"], scope: "app",
    engine: "wasm", effect: "blocked",
    reason: "Go's wasm backend rejects a generated function: 'function too big … exceeds 65536 blocks'",
    unblockedBy: { kind: "toolchain", detail: "a Go release that splits large wasm functions, or upstream splitting the generated parser" },
    evidence: [{ app: "mlr 6.19.0", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "rust-riscv-jemalloc-cross", ecosystem: "rust", package: "tikv-jemalloc-sys", versions: "*", scope: "dependency",
    engine: "riscv", effect: "blocked",
    reason: "jemalloc's build script fails when cross-compiling for riscv64gc-linux-musl",
    unblockedBy: { kind: "dependency", detail: "building without the jemalloc allocator (upstream feature or cfg)" },
    evidence: [{ app: "ripgrep 14.1.1", observed: "2026-11-28", source: BASELINE }],
    // Only when the app actually enables it for musl targets: see triage/rust.mjs.
    targetCfg: true,
  },
  {
    id: "rust-riscv-jemalloc-sys-cross", ecosystem: "rust", package: "jemalloc-sys", versions: "*", scope: "dependency",
    engine: "riscv", effect: "blocked",
    reason: "jemalloc's build script fails when cross-compiling for riscv64gc-linux-musl",
    unblockedBy: { kind: "dependency", detail: "building without the jemalloc allocator" },
    evidence: [{ app: "ripgrep 14.1.1 (tikv fork)", observed: "2026-11-28", source: BASELINE }],
    targetCfg: true,
  },
  {
    id: "rust-wasm-memmap2", ecosystem: "rust", package: "memmap2", versions: "*", scope: "dependency",
    engine: "wasm", effect: "risky",
    reason: "memmap2 cannot map files on wasip1; apps without a read fallback fail at run time (sd: 'platform not supported'; ripgrep falls back and works)",
    unblockedBy: { kind: "dependency", detail: "a read() fallback in the app" },
    evidence: [{ app: "sd 1.0.0 (fails)", observed: "2026-11-28", source: BASELINE }, { app: "ripgrep 14.1.1 (works)", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "rust-wasm-sd-1.0.0", ecosystem: "rust", package: "sd", versions: ["1.0.0"], scope: "app",
    engine: "wasm", effect: "blocked",
    reason: "sd memory-maps its input and exits 1 with 'platform not supported' on wasip1",
    unblockedBy: { kind: "upstream", detail: "a read fallback in sd" },
    evidence: [{ app: "sd 1.0.0", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "rust-riscv-sd-1.0.0", ecosystem: "rust", package: "sd", versions: ["1.0.0"], scope: "app",
    engine: "riscv", effect: "blocked",
    reason: "sd exits 1 with 'Function not implemented (os error 38)' on the RISC-V runner (an unimplemented syscall)",
    unblockedBy: { kind: "nano", capability: "syscall", detail: "the syscall sd needs (identify it from a trace pass)" },
    evidence: [{ app: "sd 1.0.0", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "rust-riscv-fend-1.5.8", ecosystem: "rust", package: "fend", versions: ["1.5.8"], scope: "app",
    engine: "riscv", effect: "blocked",
    reason: "fend --version panics (exit 101) on the RISC-V runner; it exits 0 upstream",
    unblockedBy: { kind: "nano", capability: "unknown", detail: "diagnose the panic on the RISC-V runner" },
    evidence: [{ app: "fend 1.5.8", observed: "2026-11-28", source: BASELINE }],
  },
  {
    id: "rust-wasm-fend-1.5.8", ecosystem: "rust", package: "fend", versions: ["1.5.8"], scope: "app",
    engine: "wasm", effect: "blocked",
    reason: "fend uses std::os::unix, which does not exist on wasm32-wasip1, so the build fails",
    unblockedBy: { kind: "upstream", detail: "cfg-gating the unix-only code" },
    evidence: [{ app: "fend 1.5.8", observed: "2026-11-28", source: BASELINE }],
  },
];

/** Does a rule's version selector cover this version? */
export function versionMatches(selector, version) {
  if (selector === "*") return true;
  if (!Array.isArray(selector) || !version) return false;
  const norm = (v) => String(v).replace(/^v/, "");
  return selector.some((s) => norm(s) === norm(version));
}
