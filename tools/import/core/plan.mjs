// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Deterministic build planner. Given resolved inputs, a policy and the pinned
// runtime, it produces a bounded, ordered list of build attempts — and a list
// of combinations it deliberately does not attempt, each with a reason. No
// upstream code is executed and nothing here depends on wall-clock time, so
// the same inputs always give the same plan. Portable: no node: imports.

import { TARGETS } from "./templates.mjs";
import { triage as runTriage, baselineEvidence, orderEngines, TARGET_ENGINE } from "./triage/index.mjs";

export class PlanError extends Error {
  constructor(code, message) { super(message); this.name = "PlanError"; this.code = code; }
}

const BIN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/**
 * @param {object} resolved   output of resolve()
 * @param {object} policy     a policy from policy.mjs
 * @param {object} opts
 *   triage        result of triage() — which engines are viable, in what order.
 *                 Without it a baseline triage is run from `profiles`.
 *   profiles      engine profiles for the pinned runtime (profilesFor())
 *   force         engines to attempt even if triage says impossible/blocked
 *   bin           binary to build (operator override; else inferred)
 *   goPackage     Go main package (operator override; else from the reference)
 *   targets       restrict to these targets (operator override)
 *   features / noDefaultFeatures / cargoPackage   Rust build selection
 *   prebuiltVerified  [{name,url,sha256}] release assets whose sha256 is known
 * @returns {{ bin, attempts: object[], skipped: object[] }}
 */
export function plan(resolved, policy, opts = {}) {
  const eco = resolved.ecosystem;
  const order = policy.targets[eco];
  if (!order) throw new PlanError("unsupported-ecosystem", `policy ${policy.id} has no targets for ecosystem ${eco}`);

  const bin = opts.bin || (resolved.bins && resolved.bins.length === 1 ? resolved.bins[0] : null) ||
    (resolved.bins && resolved.bins.includes(resolved.name) ? resolved.name : null) ||
    (resolved.bins && resolved.bins.length > 1 ? null : resolved.name);
  if (!bin) throw new PlanError("ambiguous-binary", `${resolved.name} builds several binaries (${resolved.bins.join(", ")}) — choose one with --bin`);
  if (!BIN.test(bin)) throw new PlanError("invalid-binary", `binary name ${JSON.stringify(bin)} is not acceptable`);
  if (opts.bin && resolved.bins && resolved.bins.length && !resolved.bins.includes(opts.bin))
    throw new PlanError("unknown-binary", `${resolved.name} has no binary ${opts.bin} (has: ${resolved.bins.join(", ")})`);

  if (opts.targets) for (const t of opts.targets) if (!TARGETS[t]) throw new PlanError("unknown-target", `unknown target ${t}`);

  // Triage decides which engines are worth a container and in what order:
  // impossible/blocked ones are skipped with their reasons (unless forced), the
  // rest are tried cheapest-and-most-likely first, one at a time.
  const tri = opts.triage || runTriage({ resolved, evidence: baselineEvidence(resolved), profiles: opts.profiles || {} });
  const { viable, skipped: excluded } = orderEngines(tri);
  const force = new Set(opts.force || []);
  const allowed = new Set(opts.targets && opts.targets.length ? opts.targets : order);
  const attempts = [];
  const skipped = [];
  for (const e of excluded) {
    if (!e.target || !allowed.has(e.target)) continue;
    if (force.has(e.engine)) { viable.push(e); continue; }
    skipped.push({ target: e.target, strategy: eco, reason: e.verdict, detail: e.reasons.map((r) => r.detail).join("; "), unblockedBy: e.unblockedBy });
  }
  const wanted = viable.filter((e) => e.target && allowed.has(e.target)).map((e) => e.target);
  const common = {
    bin,
    source: resolved.source,
    ...(eco === "rust" ? {
      ...(opts.cargoPackage ? { pkg: opts.cargoPackage } : {}),
      ...(opts.features ? { features: opts.features } : {}),
      ...(opts.noDefaultFeatures ? { noDefaultFeatures: true } : {}),
    } : {}),
    ...(eco === "go" ? { goPackage: opts.goPackage || resolved.goPackage || "." } : {}),
  };

  // Binary-first: a verified upstream static RV64GC asset is tried before
  // compiling for that target. It gets no trust from its origin — it passes the
  // same gates as a built candidate.
  const riscv = "riscv64gc-linux-musl";
  const pre = (opts.prebuiltVerified || []).find((p) => /^[0-9a-f]{64}$/.test(p.sha256 || ""));

  for (const target of wanted) {
    const verdict = tri.engines.find((e) => e.engine === TARGET_ENGINE[target])?.verdict || "plausible";
    if (target === riscv && pre) {
      attempts.push({ strategy: "prebuilt", ecosystem: eco, target, kind: TARGETS[target].kind, abi: TARGETS[target].abi, verdict, bin, source: { kind: "prebuilt", url: pre.url, sha256: pre.sha256, name: pre.name }, prebuilt: pre });
    }
    attempts.push({ strategy: eco, ecosystem: eco, target, kind: TARGETS[target].kind, abi: TARGETS[target].abi, verdict, ...common });
  }

  const bounded = attempts.slice(0, policy.maxAttempts);
  for (const a of attempts.slice(policy.maxAttempts)) skipped.push({ target: a.target, strategy: a.strategy, reason: "attempt-budget", detail: `policy allows at most ${policy.maxAttempts} attempts per import` });
  bounded.forEach((a, i) => { a.index = i; });
  return { bin, attempts: bounded, skipped, triage: tri };
}

// ---------------------------------------------------------------------------
// Test specifications
// ---------------------------------------------------------------------------

const TEST_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Validate operator-supplied tests. Each test is
 *   { id, argv: [bin, ...], fixtures?: [{from, to}], stdin?: string, cwd?: string, smoke?: boolean, expectFailure?: boolean }
 * `fixtures[].to` and `cwd` must be absolute, normalized and under the policy
 * fixture root; `from` is a relative path inside the fixture directory.
 * Returns the tests with a smoke test (`<bin> --version`) prepended if none
 * was given, and the index of the primary (first functional) test, or -1.
 */
export function normalizeTests(tests, bin, policy) {
  const out = [];
  const seen = new Set();
  const under = (p, what) => {
    if (typeof p !== "string" || !p.startsWith(policy.fixtureRoot) || p.includes("//") || p.split("/").some((s) => s === ".." || s === "."))
      throw new PlanError("invalid-test", `${what} must be a normalized absolute path under ${policy.fixtureRoot} (got ${JSON.stringify(p)})`);
  };
  for (const t of tests || []) {
    if (!t || typeof t !== "object") throw new PlanError("invalid-test", "a test must be an object");
    if (!TEST_ID.test(t.id || "")) throw new PlanError("invalid-test", `bad test id ${JSON.stringify(t.id)}`);
    if (seen.has(t.id)) throw new PlanError("invalid-test", `duplicate test id ${t.id}`);
    seen.add(t.id);
    if (!Array.isArray(t.argv) || t.argv.length === 0 || t.argv.some((a) => typeof a !== "string" || a.includes("\0")))
      throw new PlanError("invalid-test", `test ${t.id}: argv must be a non-empty array of strings`);
    if (t.argv[0] !== bin) throw new PlanError("invalid-test", `test ${t.id}: argv[0] must be the app binary (${bin})`);
    const fixtures = [];
    for (const f of t.fixtures || []) {
      if (typeof f.from !== "string" || f.from.startsWith("/") || f.from.split("/").some((s) => s === ".." || s === ""))
        throw new PlanError("invalid-test", `test ${t.id}: fixture source must be a relative path without '..' (got ${JSON.stringify(f.from)})`);
      under(f.to, `test ${t.id}: fixture target`);
      fixtures.push({ from: f.from, to: f.to });
    }
    if (t.cwd !== undefined) under(t.cwd.endsWith("/") ? t.cwd : t.cwd + "/", `test ${t.id}: cwd`);
    if (t.stdin !== undefined && typeof t.stdin !== "string") throw new PlanError("invalid-test", `test ${t.id}: stdin must be a string`);
    out.push({
      id: t.id, argv: t.argv, fixtures,
      ...(t.cwd !== undefined ? { cwd: t.cwd } : {}),
      ...(t.stdin !== undefined ? { stdin: t.stdin } : {}),
      ...(t.smoke ? { smoke: true } : {}),
      // A functional test whose correct upstream behaviour is a non-zero exit
      // (a linter finding problems, a diff reporting differences).
      ...(t.expectFailure ? { expectFailure: true } : {}),
    });
  }
  if (!out.some((t) => t.smoke)) {
    if (seen.has("version")) throw new PlanError("invalid-test", "test id 'version' is reserved for the smoke test unless it is marked smoke");
    out.unshift({ id: "version", argv: [bin, "--version"], fixtures: [], smoke: true });
  }
  if (out.length > policy.maxTests) throw new PlanError("invalid-test", `too many tests (${out.length} > ${policy.maxTests})`);
  return { tests: out, primary: out.findIndex((t) => !t.smoke) };
}

/**
 * Choose the test that goes into the recipe's run.json — the only one the
 * catalog's CI gate checks. It is the functional test whose upstream reference
 * printed the most, so the golden is as discriminating as possible (two
 * unrelated tools both printing "2\n" share a golden). Ties keep the earlier
 * test. Returns -1 when there is no functional test with a usable reference.
 * @param {object[]} tests       normalized tests
 * @param {object} referenceById { [testId]: { stdoutBytes, ... } }
 */
export function choosePrimary(tests, referenceById) {
  let best = -1, bestBytes = -1;
  tests.forEach((t, i) => {
    if (t.smoke) return;
    const n = Number(referenceById?.[t.id]?.stdoutBytes);
    if (Number.isFinite(n) && n > bestBytes) { best = i; bestBytes = n; }
  });
  return best;
}
