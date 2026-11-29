#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// The conformance gate (spec §5.3). A submission passes only if ALL hold; the
// first failure is the rejection reason and the process exits non-zero so CI
// fails the PR with that reason in the log.
//
//   1. Loads.                 verdict.loaded === true
//   2. Exits as expected.     verdict.exitCode === expect.exitCode
//   3. Deterministic+correct. verdict.stdoutSha256 === expect.stdoutSha256
//   4. No fault.              verdict.faulted === false
//   5. Supported syscalls.    verdict.enosys === false AND every syscall used is
//                             present in nano-syscalls.json
//
// Budgets (maxInstructions, maxWallMs) are SOFT: they fail only runaway / slow
// binaries, and are reported but evaluated last.
//
// Usage: node gate.mjs <verdict.json> <nano-syscalls.json> [--recipe <dir>]
//        (expect block read from <recipe>/test/run.json, or embedded in the verdict)
// Library: import { gate } from "./gate.mjs" — pure, no I/O, never exits.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const isSha256 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/**
 * Pure gate. Applies the five hard checks in order (first failure wins), then
 * the soft budgets.
 * @param {object} verdict   conformance verdict
 * @param {object} expect    run.json `expect` block
 * @param {object} syscallsDoc  parsed nano-syscalls.json ({ nano_version, supported })
 * @returns {{ ok: boolean, reason?: string, check?: number, notes: string[], warnings: string[], used: number[] }}
 *   `check` is the number (1-5) of the failed hard check, or 6 for the budget cap.
 */
export function gate(verdict, expect, syscallsDoc) {
  const supported = new Set((syscallsDoc.supported || []).map(Number));
  const notes = [];
  const warnings = [];
  const used = Object.keys(verdict.syscalls || {}).map(Number);
  const reject = (check, reason) => ({ ok: false, check, reason, notes, warnings, used });

  // 1. Loads.
  if (verdict.loaded !== true) return reject(1, "did not load (vm_load_elf failed — bad ELF or unsupported segment)");

  // 2. Exit code.
  if (Number(verdict.exitCode) !== Number(expect.exitCode))
    return reject(2, `exit code ${verdict.exitCode}, expected ${expect.exitCode}`);

  // 3. Deterministic + correct golden output. A missing/empty/"TBD" golden is a
  // rejection, never a skip: an uncaptured golden must not pass the gate.
  if (!isSha256(expect.stdoutSha256))
    return reject(3, `no golden stdoutSha256 in expect (got ${JSON.stringify(expect.stdoutSha256)}) — capture it with tools/capture-golden.mjs`);
  if (!isSha256(verdict.stdoutSha256))
    return reject(3, `verdict has no valid stdoutSha256 (got ${JSON.stringify(verdict.stdoutSha256)})`);
  if (verdict.stdoutSha256 !== expect.stdoutSha256)
    return reject(3, `stdout sha256 mismatch (nondeterminism or wrong output)\n  got      ${verdict.stdoutSha256}\n  expected ${expect.stdoutSha256}`);

  // 4. No fault.
  if (verdict.faulted === true) return reject(4, "faulted (illegal instruction or bad memory access — narrow with --trace)");

  // 5. Supported syscalls only.
  if (verdict.enosys === true) return reject(5, "hit an unimplemented syscall (ENOSYS) — avoid it or file a nano syscall request");
  const unsupported = used.filter((nr) => !supported.has(nr));
  if (unsupported.length > 0)
    return reject(5, `uses syscalls outside the nano set: ${unsupported.sort((a, b) => a - b).join(", ")} (nano ${syscallsDoc.nano_version})`);
  if (used.length === 0)
    notes.push("WARNING: no syscalls observed — run the trace pass (nano.trace.wasm) so the syscall gate is meaningful");

  // --- Soft budgets (reported; fail only on runaway). ---
  if (expect.maxInstructions && Number(verdict.instructions) > Number(expect.maxInstructions))
    warnings.push(`instructions ${verdict.instructions} > budget ${expect.maxInstructions}`);
  if (expect.maxWallMs && Number(verdict.wallMs) > Number(expect.maxWallMs))
    warnings.push(`wallMs ${verdict.wallMs} > budget ${expect.maxWallMs}`);
  if (verdict.budgetExceeded) {
    warnings.push("runner hit its hard budget cap (binary may not terminate)");
    // Treat a hard-cap timeout as a failure (runaway binary); pure over-budget is a warning.
    return reject(6, "budget exceeded — binary too slow or non-terminating (optimize or raise the budget with justification)");
  }
  return { ok: true, notes, warnings, used };
}

function main() {
  const die = (reason) => { console.error(`REJECTED: ${reason}`); process.exit(1); };
  const [verdictPath, syscallsPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const getOpt = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };

  if (!verdictPath || !existsSync(verdictPath)) die(`verdict file not found: ${verdictPath}`);
  if (!syscallsPath || !existsSync(syscallsPath)) die(`nano-syscalls.json not found: ${syscallsPath}`);

  const verdict = JSON.parse(readFileSync(verdictPath, "utf8"));
  const syscallsDoc = JSON.parse(readFileSync(syscallsPath, "utf8"));

  const recipeDir = getOpt("--recipe");
  let expect = verdict.expect;
  if (!expect && recipeDir) {
    const run = JSON.parse(readFileSync(resolve(recipeDir, "test/run.json"), "utf8"));
    expect = run.expect;
  }
  if (!expect) die("no expected result (pass --recipe <dir> or embed expect in verdict)");

  const r = gate(verdict, expect, syscallsDoc);
  for (const n of r.notes) console.error(n);
  if (r.warnings.length) {
    console.error("SOFT BUDGET WARNINGS:");
    for (const w of r.warnings) console.error(`  - ${w}`);
  }
  if (!r.ok) die(r.reason);
  console.log(`ACCEPTED: loaded, exit ${verdict.exitCode}, golden ${String(verdict.stdoutSha256).slice(0, 12)}…, ${r.used.length} syscalls, ${verdict.instructions} insns, ${verdict.wallMs}ms`);
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
