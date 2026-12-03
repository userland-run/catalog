// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Import states, build-failure classification and the compatibility report.
// Portable: no node: imports.

// Import state machine (spec §10.1). Terminal: published, incompatible, failed, canceled.
export const STATES = [
  "submitted", "resolving", "planning", "building", "qualifying",
  "awaiting-review", "release-queued", "publishing", "published",
  "incompatible", "failed", "canceled",
];
export const TERMINAL = new Set(["published", "incompatible", "failed", "canceled"]);

const NEXT = {
  submitted: ["resolving", "failed", "canceled"],
  resolving: ["planning", "failed", "incompatible", "canceled"],
  planning: ["building", "incompatible", "failed", "canceled"],
  building: ["qualifying", "incompatible", "failed", "canceled"],
  qualifying: ["awaiting-review", "incompatible", "failed", "canceled"],
  "awaiting-review": ["release-queued", "canceled"],
  "release-queued": ["publishing"],
  publishing: ["published", "failed"],
};
export const canTransition = (from, to) => (NEXT[from] || []).includes(to);

// Compatibility-database status per target (spec §15).
export const TARGET_STATUS = ["built", "qualified", "incompatible", "failed", "skipped", "smoke-only"];

/**
 * Classify a failed build from its log. Deterministic and ordered: the first
 * matching rule wins. `retryable` marks transient infrastructure failures;
 * compiler errors and incompatibilities are never retried automatically.
 */
const FAILURE_RULES = [
  { cls: "network", retryable: true, re: /(Could not resolve host|Temporary failure in name resolution|Connection (reset|timed out|refused)|TLS handshake timeout|curl: \((6|7|28|35|56)\)|spurious network error|i\/o timeout|503 Service Unavailable|502 Bad Gateway)/i },
  { cls: "pin-mismatch", retryable: false, re: /(sha256 mismatch for|upstream tag moved; refusing to build|expected a 40-hex commit sha|expected a 64-hex sha256)/ },
  { cls: "missing-lockfile", retryable: false, re: /(the lock file .* needs to be updated but --locked was passed|cannot (create|update) the lock file .* because --locked was passed|--locked was passed to prevent this|Cargo\.lock.*(not found|does not exist))/i },
  { cls: "toolchain-too-old", retryable: false, re: /(requires rustc \d|is not supported by the current version of (rustc|Cargo)|requires go >= ?\d|go\.mod requires go >= ?\d|note: module requires Go \d|feature `edition\d+` is required)/i },
  // Before the generic build-script rule: a failing allocator build script is
  // its own, well-understood case (jemalloc does not cross-compile to riscv64 musl).
  { cls: "allocator", retryable: false, re: /failed to run custom build command for `(tikv-jemalloc-sys|jemalloc-sys|libmimalloc-sys|mimalloc-sys) v/ },
  { cls: "toolchain-limit", retryable: false, re: /(function too big|exceeds 65536 blocks)/ },
  { cls: "c-dependency", retryable: false, re: /(failed to run custom build command for|could not find native static library|pkg-config (has not been|exited)|cmake.*not (found|installed)|fatal error: .*\.h: No such file|CGO_ENABLED|cgo: C compiler|requires cgo|build constraints exclude all Go files.*\bcgo\b)/i },
  { cls: "unsupported-target", retryable: false, re: /(build constraints exclude all Go files|unsupported GOOS\/GOARCH|can't find crate for `std`|target (may not be|is not) (installed|supported)|is not supported on this (target|platform)|compile_error!.*(target|platform|wasm|wasi)|undefined: syscall\.|could not find `(unix|sys|imp|os)` in|unresolved import `(std::os::unix|libc|nix)|cannot find (function|value|type) .* in (module|crate) `(libc|sys|imp)`|not supported on wasm|wasip1.*not supported)/i },
  // A dependency that has no implementation for the target OS/arch: its
  // platform files are excluded, leaving the symbols they define undefined.
  { cls: "unsupported-target", retryable: false, re: /\/pkg\/mod\/[^\s:]+\.go:\d+:\d+: undefined: / },
  { cls: "missing-binary", retryable: false, re: /(no bin target named|cp: cannot stat .*\/release\/|is not a main package|no Go files in|cannot find main module|package .* is not in std)/i },
  { cls: "resource-budget", retryable: false, re: /(No space left on device|Cannot allocate memory|signal: 9, SIGKILL|out of memory|LLVM ERROR: out of memory)/i },
  { cls: "compile-error", retryable: false, re: /(error(\[E\d+\])?: |could not compile|\.go:\d+:\d+: )/ },
];

export function classifyFailure(log, { timedOut = false } = {}) {
  if (timedOut) return { class: "resource-budget", retryable: false, detail: "build exceeded its wall-clock limit" };
  const text = log.length > 400_000 ? log.slice(0, 100_000) + log.slice(-300_000) : log;
  for (const r of FAILURE_RULES) {
    const m = r.re.exec(text);
    if (m) {
      const start = text.lastIndexOf("\n", m.index) + 1;
      let end = text.indexOf("\n", m.index);
      if (end < 0) end = text.length;
      const culprit = r.retryable ? null : attributeFailure(text);
      return { class: r.cls, retryable: r.retryable, detail: text.slice(start, end).trim().slice(0, 300), ...(culprit ? { culprit } : {}) };
    }
  }
  const last = text.trim().split("\n").filter(Boolean).pop() || "";
  return { class: "unknown", retryable: false, detail: last.slice(0, 300) };
}

/**
 * Name the dependency a deterministic build failure comes from, when the log
 * says so. This is what turns a failure into a knowledge-base proposal
 * (ADR-0018): "<package>@<version> fails on <engine> because …".
 * @returns {{ecosystem, package, version}|null}
 */
export function attributeFailure(log) {
  // Go: the failing file lives in the module cache: …/pkg/mod/<module>@<version>/<file>.go:L:C: …
  // Module paths are case-encoded there ('!x' = 'X').
  let m = /\/pkg\/mod\/([^@\s]+)@(v[^/\s]+)\/[^\s:]+\.go:\d+:\d+: /.exec(log);
  if (m) return { ecosystem: "go", package: m[1].replace(/!([a-z])/g, (_, c) => c.toUpperCase()), version: m[2] };
  // Rust: a dependency's build script failed.
  m = /failed to run custom build command for `([A-Za-z0-9_-]+) v([0-9][^`\s]*)`/.exec(log);
  if (m) return { ecosystem: "rust", package: m[1], version: m[2] };
  // Rust: a compile error located in a registry crate's source.
  m = /error(?:\[E\d+\])?: [^\n]*\n\s*--> [^\n]*\/registry\/src\/[^/\n]+\/([A-Za-z0-9_-]+?)-(\d+\.\d+\.\d+[^/\n]*)\//.exec(log);
  if (m) return { ecosystem: "rust", package: m[1], version: m[2] };
  return null;
}

// ---------------------------------------------------------------------------
// Report rendering
// ---------------------------------------------------------------------------

export const GATES = [
  ["G0", "source"], ["G1", "artifact"], ["G2", "startup"], ["G3", "correctness"],
  ["G4", "compatibility"], ["G5", "performance"], ["G6", "supply chain"], ["G7", "browser"],
];

const ICON = { pass: "pass", fail: "FAIL", review: "review", skip: "not run", warn: "warn" };
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const short = (h) => (h ? `\`${String(h).slice(0, 12)}…\`` : "—");
const kb = (n) => (n == null ? "—" : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`);

/** Overall status of one attempt from its gates. */
export function attemptVerdict(gates) {
  const st = (g) => gates?.[g]?.status;
  if (["G1", "G2", "G3", "G4", "G6"].some((g) => st(g) === "fail") || st("G0") === "fail" || st("G5") === "fail") return "incompatible";
  if (st("G3") === "skip") return "smoke-only";
  if (["G1", "G2", "G3", "G4", "G6"].every((g) => st(g) === "pass")) return "qualified";
  return "incompatible";
}

/** Markdown compatibility report — also the body of the recipe pull request. */
export function renderReport(r) {
  const L = [];
  L.push(`# Import report: ${r.app} ${r.version}`, ``);
  L.push(`- **Requested:** \`${r.requested}\``);
  L.push(`- **Resolved:** ${describeSource(r.resolved?.source)}`);
  if (r.resolved?.repository) L.push(`- **Repository:** ${r.resolved.repository}`);
  L.push(`- **Licence:** ${r.resolved?.license || "unknown"} (${r.license?.status === "pass" ? "eligible" : "needs review"})`);
  L.push(`- **Policy:** \`${r.policy}\` · **Runtime:** nano ${r.runtime?.version} (${short(r.runtime?.digest)}) · **Toolchain:** ${r.toolchain?.id || "—"} (${short(r.toolchain?.digest)})`);
  L.push(`- **Import key:** ${short(r.importKey)}`);
  L.push(`- **Result:** **${r.status}**` + (r.selected ? ` — selected target \`${r.selected.target}\` (${r.selected.reason})` : ""), ``);
  if (r.notes?.length) { L.push(...r.notes.map((n) => `> ${n}`), ``); }

  if (r.triage?.length) {
    // Feasibility triage (ADR-0018): decided before any container started.
    L.push(`## Engines (triage)`, ``, `| Engine | Verdict | Why | Would change it |`, `|---|---|---|---|`);
    for (const e of r.triage) {
      const why = e.reasons?.length ? e.reasons.map((x) => x.detail).join("; ") : "no evidence against it";
      const un = (e.unblockedBy || []).map((u) => u.detail).join("; ");
      L.push(`| ${e.engine} | **${e.verdict}** | ${esc(why)} | ${esc(un || "—")} |`);
    }
    L.push(``);
  }

  L.push(`## Targets`, ``, `| Target | Strategy | Status | Artifact | Size | Compressed | Reason |`, `|---|---|---|---|---|---|---|`);
  for (const a of r.attempts || []) {
    L.push(`| \`${a.target}\` | ${a.strategy} | **${a.status}** | ${short(a.artifact?.sha256)} | ${kb(a.artifact?.size)} | ${kb(a.metrics?.compressedBytes)} | ${esc(a.reason || "")} |`);
  }
  for (const s of r.skipped || []) L.push(`| \`${s.target}\` | ${s.strategy} | skipped | — | — | — | ${esc(`${s.reason}: ${s.detail}`)} |`);
  L.push(``);

  for (const a of r.attempts || []) {
    if (!a.gates) continue;
    L.push(`### \`${a.target}\` — gates`, ``, `| Gate | Result | Evidence |`, `|---|---|---|`);
    for (const [g, name] of GATES) {
      const x = a.gates[g] || { status: "skip", detail: "" };
      L.push(`| ${g} ${name} | ${ICON[x.status] || x.status} | ${esc(x.detail)} |`);
    }
    L.push(``);
    if (a.tests?.length) {
      L.push(`| Test | Command | Reference | Nano | Match | Instructions |`, `|---|---|---|---|---|---|`);
      for (const t of a.tests) {
        L.push(`| ${t.id}${t.smoke ? " (smoke)" : ""} | \`${esc(t.argv.join(" "))}\` | exit ${t.reference?.exitCode ?? "—"}, ${short(t.reference?.stdoutSha256)} | exit ${t.nano?.exitCode ?? "—"}, ${short(t.nano?.stdoutSha256)} | ${t.match === true ? "yes" : t.match === false ? "**no**" : "—"} | ${t.nano?.instructions ?? "—"} |`);
      }
      L.push(``);
    }
    if (a.syscalls?.length) L.push(`Syscalls exercised: ${a.syscalls.join(", ")}`, ``);
    if (a.imports?.length) L.push(`WASI imports: ${a.imports.join(", ")}`, ``);
  }

  if (r.proposedRules?.length) {
    L.push(`## Proposed knowledge rules`, ``,
      `A build failed deterministically in a dependency. Adding the rule below to \`tools/import/knowledge/rules.mjs\` lets the triage rule this engine out for every app that uses it, before any container starts (ADR-0018).`, ``,
      "```js", ...r.proposedRules.map((x) => JSON.stringify(x) + ","), "```", ``);
  }

  L.push(`## Coverage and limits`, ``);
  L.push(`- A passing fixture shows agreement with the upstream reference build on the tested commands only; it does not show every code path works.`);
  L.push(`- Expected output is the sha256 of the reference build's stdout. No normalization is applied; stderr is not compared.`);
  L.push(`- G7 (browser install and run) is ${(r.attempts || []).some((a) => a.gates?.G7?.status === "pass") ? "recorded above" : "not part of this report"}.`);
  if (r.selected) L.push(`- The selected target is the first to qualify in triage order (most likely, then cheapest engine); later targets were not built (ADR-0016, ADR-0018). Review it.`);
  L.push(``);
  return L.join("\n");
}

function describeSource(s) {
  if (!s) return "—";
  if (s.kind === "git") return `${s.repo} tag \`${s.tag}\` = commit \`${s.commit}\``;
  if (s.kind === "crate") return `crates.io \`${s.name}@${s.version}\` sha256 \`${s.sha256}\``;
  if (s.kind === "gomod") return `Go module \`${s.module}@${s.version}\` zip sha256 \`${s.sha256}\`${s.h1 ? ` (sumdb ${s.h1})` : ""}`;
  if (s.kind === "prebuilt") return `release asset ${s.url} sha256 \`${s.sha256}\``;
  return s.kind;
}
