// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Versioned import policies. A policy is data: which targets to attempt, which
// combinations are known not to work on the pinned runtime, which licences are
// eligible, and the limits and budgets applied. Changing any of it means a new
// `revision`, which changes the import key and the qualification key — an
// earlier verdict is never silently reused under different rules.
//
// Budgets are calibration values, not universal requirements (spec §8, §9.4).
// Portable: no node: imports.

const MiB = 1024 * 1024;

export const POLICIES = {
  "balanced-v1": {
    id: "balanced-v1",
    revision: 1,
    // Attempt order per ecosystem. The order is also the default selection order
    // among qualifying candidates until measured ranking exists (ADR-0016).
    targets: {
      rust: ["wasm32-wasip1", "riscv64gc-linux-musl"],
      go: ["wasm32-wasip1", "riscv64gc-linux-musl"],
    },
    maxAttempts: 3,
    // Combinations known to fail on the pinned nano runtime. The planner skips
    // them and records the reason instead of spending a build. Each entry is
    // evidence for runtime planning (ADR-0012), not something the factory fixes.
    knownBlockers: [
      {
        ecosystem: "go",
        target: "riscv64gc-linux-musl",
        nano: ["0.1.0", "0.3.0"],
        code: "go-runtime-arena-mmap",
        detail: "Go's runtime fails at startup on the RISC-V runner while reserving/mapping its heap arena " +
          "(nano 0.1.0: 'out of memory: cannot allocate 4194304-byte block'; nano 0.3.0: 'cannot map pages in arena address space'). " +
          "Measured 2026-11-28 with gojq v0.12.19 built by go1.27.1.",
      },
    ],
    // SPDX identifiers eligible for automatic candidate generation. Anything else
    // (or an unknown licence) is not rejected but marked for explicit review.
    licenses: [
      "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense",
      "Zlib", "MPL-2.0", "CC0-1.0", "BSL-1.0", "Unicode-3.0", "Unicode-DFS-2016",
    ],
    limits: { wallSeconds: 900, outputBytes: 64 * MiB, logBytes: 10 * MiB },
    budgets: { maxCompressedBytes: 8 * MiB, maxInstructions: 2_000_000_000, maxWallMs: 30_000 },
    // Fixtures may only be staged below this guest path (also the only
    // writable location for a reference run in the builder).
    fixtureRoot: "/in/",
    maxTests: 16,
  },
};

export function getPolicy(id = "balanced-v1") {
  const p = POLICIES[id];
  if (!p) throw new Error(`unknown policy ${JSON.stringify(id)}`);
  return p;
}

export const policyTag = (p) => `${p.id}@${p.revision}`;

/**
 * Classify an SPDX licence expression against the policy allowlist.
 * Handles "A OR B", "A AND B", "A/B" (legacy Cargo), parentheses and "WITH"
 * exceptions conservatively:
 *   - OR: eligible if any alternative is eligible
 *   - AND: eligible only if every part is eligible
 *   - WITH <exception>: not auto-eligible
 * @returns {{status:"pass"|"review", detail:string}}
 */
export function classifyLicense(expr, policy) {
  if (!expr || typeof expr !== "string") return { status: "review", detail: "licence unknown — needs manual review" };
  const allow = new Set(policy.licenses.map((l) => l.toLowerCase()));
  const tokens = expr.replace(/\//g, " OR ").match(/\(|\)|[^\s()]+/g) || [];
  let i = 0;
  const peek = () => tokens[i];
  const upper = (t) => (t || "").toUpperCase();
  function parseOr() {
    let v = parseAnd();
    while (upper(peek()) === "OR") { i++; const r = parseAnd(); v = v || r; }
    return v;
  }
  function parseAnd() {
    let v = parseAtom();
    while (upper(peek()) === "AND") { i++; const r = parseAtom(); v = v && r; }
    return v;
  }
  function parseAtom() {
    const t = tokens[i++];
    if (t === undefined) throw new Error("unexpected end");
    if (t === "(") { const v = parseOr(); if (tokens[i++] !== ")") throw new Error("missing )"); return v; }
    if (t === ")") throw new Error("unexpected )");
    let ok = allow.has(t.replace(/\+$/, "").toLowerCase());
    if (upper(peek()) === "WITH") { i += 2; ok = false; }
    return ok;
  }
  try {
    const ok = parseOr();
    if (i !== tokens.length) throw new Error("trailing tokens");
    return ok
      ? { status: "pass", detail: `${expr} is on the ${policyTag(policy)} allowlist` }
      : { status: "review", detail: `${expr} is not on the ${policyTag(policy)} allowlist — needs manual review` };
  } catch {
    return { status: "review", detail: `could not parse licence expression ${JSON.stringify(expr)} — needs manual review` };
  }
}
