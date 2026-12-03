// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Independent qualifier (ADR-0007). Takes an immutable candidate artifact by
// hash, verifies it, and runs it on the pinned nano runtime with the catalog's
// own harness. It never reads anything a builder said about the artifact
// beyond the bytes themselves, and it is the only component that produces
// gate verdicts.
//
// Gates decided here: G0 source, G1 artifact, G2 startup, G3 correctness,
// G4 compatibility, G5 performance, G6 supply chain. G7 (browser) is run
// separately (tools/import/node/browser-gate.mjs) and recorded as "skip" here.
//
// Expected results come from the reference run (ADR-0015), never from nano's
// own output.

import { gzipSync } from "node:zlib";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runPass } from "../../nano-conformance.mjs";
import { gate } from "../../gate.mjs";
import { captureByKind } from "../../capture-verdict.mjs";
import { classifyLicense, policyTag } from "../core/policy.mjs";
import { attemptVerdict } from "../core/report.mjs";
import { sha256Bytes } from "./store-fs.mjs";
import { validateArtifact } from "./validate.mjs";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const G = (status, detail) => ({ status, detail });

/**
 * A reference result is usable as an expectation only if the reference
 * program actually ran to completion and, for a functional test, said
 * something. A crash or empty output is not a golden (the catalog has 13
 * recipes whose golden asserts a startup crash; the factory never adds more).
 */
export function referenceProblem(test, ref) {
  if (!ref) return "no reference result";
  if (ref.error) return `reference could not be started: ${ref.error}`;
  if (ref.timedOut) return "reference run timed out";
  if (ref.overflow) return "reference output exceeded the capture limit";
  if (ref.signal) return `reference was killed by ${ref.signal}`;
  if (!Number.isInteger(ref.exitCode)) return "reference has no exit code";
  if (ref.exitCode >= 126) return `reference exit code ${ref.exitCode} indicates a crash or exec failure`;
  if (!test.smoke) {
    if (ref.stdoutBytes === 0 || ref.stdoutSha256 === EMPTY_SHA) return "reference produced no stdout — an empty golden proves nothing";
    if (ref.exitCode !== 0 && !test.expectFailure) return `reference exits ${ref.exitCode}; a functional test must succeed upstream (or be marked expectFailure)`;
  }
  return null;
}

// Stage a test's fixtures the way the harness resolves them: <dir>/test/<from>.
function stageFixtures(test, fixturesDir) {
  const dir = mkdtempSync(join(tmpdir(), "factory-q-"));
  mkdirSync(join(dir, "test"), { recursive: true });
  for (const f of test.fixtures || []) {
    const dest = join(dir, "test", f.from);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(fixturesDir, f.from)));
  }
  return dir;
}

const toRun = (test) => ({
  cmd: test.argv,
  env: { LANG: "C" },
  load: (test.fixtures || []).map((f) => ({ from: f.from, to: f.to })),
  ...(test.cwd ? { cwd: test.cwd } : {}),
  ...(test.stdin !== undefined ? { stdin: test.stdin } : {}),
});

// Each pass allocates a fresh guest memory (1 GiB by default, shared, so it is
// only freed by a full GC). Without an explicit collection between passes the
// qualifier's peak grows with every test (measured: 6.3 GB for 3 tests). The
// qualifier image runs node with --expose-gc; elsewhere this is a no-op.
function releaseMemory() { globalThis.gc?.(); }

async function runElfTest(test, artifactBytes, runtimeFiles, fixturesDir) {
  const recipeDir = stageFixtures(test, fixturesDir);
  try {
    const run = toRun(test);
    const plain = await runPass({ wasmPath: runtimeFiles["nano.min.wasm"], elf: artifactBytes, run, recipeDir });
    releaseMemory();
    // Trace pass: the per-syscall coverage only nano.trace.wasm reports.
    const trace = await runPass({ wasmPath: runtimeFiles["nano.trace.wasm"], elf: artifactBytes, run, recipeDir });
    releaseMemory();
    return { ...plain, syscalls: trace.syscalls || {}, traceExitCode: trace.exitCode, traceStdoutSha256: trace.stdoutSha256 };
  } finally {
    rmSync(recipeDir, { recursive: true, force: true });
  }
}

async function runWasmTest(test, artifactPath, appName, wasmDir, fixturesDir) {
  const recipeDir = stageFixtures(test, fixturesDir);
  const started = Date.now();
  try {
    const { stdout, stderr, exitCode } = await captureByKind("wasm-app", {
      run: toRun(test), appName, bin: artifactPath, testDir: join(recipeDir, "test"), wasmDir,
    });
    return {
      loaded: true, exitCode, stdoutSha256: sha256Bytes(stdout), stdoutBytes: stdout.length,
      faulted: false, enosys: false, syscalls: {}, instructions: 0, wallMs: Date.now() - started,
      stderrPreview: String(stderr || "").slice(0, 2000),
    };
  } catch (e) {
    return { loaded: false, exitCode: null, stdoutSha256: null, faulted: true, enosys: false, syscalls: {}, instructions: 0, wallMs: Date.now() - started, stderrPreview: String(e.message || e).slice(0, 2000) };
  } finally {
    rmSync(recipeDir, { recursive: true, force: true });
    releaseMemory();
  }
}

/**
 * Qualify one candidate.
 *
 * @param {object} o
 *   attempt        planned attempt ({kind, target, bin, ...})
 *   artifactPath   path of the candidate bytes
 *   artifactSha256 hash the candidate is expected to have (from the store key)
 *   tests          normalized tests
 *   fixturesDir    directory holding fixture sources (tests[].fixtures[].from)
 *   reference      { [testId]: reference result } from the reference attempt
 *   runtime        { version, digest, files, release, syscallsDoc, wasmDir }
 *   policy, resolved, lock (the assembled build lock, or null), toolchain
 * @returns {{ gates, tests, syscalls, imports, metrics, status, reason }}
 */
export async function qualifyAttempt(o) {
  const { attempt, tests, reference = {}, runtime, policy, resolved } = o;
  const gates = {};
  const bytes = new Uint8Array(readFileSync(o.artifactPath));
  const gotSha = sha256Bytes(bytes);
  const out = { gates, tests: [], syscalls: [], imports: [], metrics: { bytes: bytes.length } };
  const done = (reason) => {
    for (const g of ["G0", "G1", "G2", "G3", "G4", "G5", "G6", "G7"]) if (!gates[g]) gates[g] = G("skip", g === "G7" ? "browser gate runs separately" : "not reached");
    out.status = attemptVerdict(gates);
    out.reason = reason || firstFailure(gates) || "";
    return out;
  };

  // ---- G0: source ----------------------------------------------------------
  const lic = classifyLicense(resolved.license, policy);
  const src = attempt.source;
  const immutable = src.kind === "git" ? /^[0-9a-f]{40}$/.test(src.commit || "") : /^[0-9a-f]{64}$/.test(src.sha256 || "");
  gates.G0 = !immutable ? G("fail", "source is not pinned to immutable content")
    : G(lic.status, `inputs pinned (${src.kind}); ${lic.detail}`);

  // ---- G6 (first half): the bytes are the bytes ----------------------------
  if (gotSha !== o.artifactSha256) {
    gates.G6 = G("fail", `candidate bytes hash to ${gotSha}, expected ${o.artifactSha256}`);
    return done("artifact digest mismatch");
  }

  // ---- G1: artifact --------------------------------------------------------
  const v = validateArtifact(bytes, attempt.kind, runtime.release);
  if (!v.ok) { gates.G1 = G("fail", v.reason); return done(v.reason); }
  if (attempt.kind === "wasm-app") out.imports = [...new Set(v.details.imports)];
  const sizeNote = `${bytes.length} bytes`;
  gates.G1 = G("pass", attempt.kind === "elf-app"
    ? `${v.details.linkage} RV64 ELF, no PT_INTERP, no DT_NEEDED${v.details.arch ? `, ${v.details.arch}` : ""}; ${sizeNote}${v.warnings.length ? `; ${v.warnings.join("; ")}` : ""}`
    : `wasm32-wasip1 command, ${v.details.imports.length} imports all within the nano ${runtime.version} runner ABI; ${sizeNote}`);

  // ---- run every test ------------------------------------------------------
  const syscalls = new Set();
  let enosys = false, budgetExceeded = false, maxInstr = 0, maxWall = 0;
  for (const t of tests) {
    const ref = reference[t.id];
    const refProblem = referenceProblem(t, ref);
    const nano = attempt.kind === "elf-app"
      ? await runElfTest(t, bytes, runtime.files, o.fixturesDir)
      : await runWasmTest(t, o.artifactPath, attempt.bin, runtime.wasmDir, o.fixturesDir);
    for (const nr of Object.keys(nano.syscalls || {})) syscalls.add(Number(nr));
    if (nano.enosys) enosys = true;
    if (nano.budgetExceeded) budgetExceeded = true;
    maxInstr = Math.max(maxInstr, Number(nano.instructions) || 0);
    maxWall = Math.max(maxWall, Number(nano.wallMs) || 0);
    const exitMatch = !refProblem && nano.exitCode === ref.exitCode;
    const outMatch = !refProblem && nano.stdoutSha256 === ref.stdoutSha256;
    // The harness itself must be deterministic: plain and trace pass agree.
    const deterministic = attempt.kind !== "elf-app" || (nano.traceStdoutSha256 === nano.stdoutSha256 && nano.traceExitCode === nano.exitCode);
    out.tests.push({
      id: t.id, argv: t.argv, smoke: !!t.smoke,
      reference: ref ? { exitCode: ref.exitCode, stdoutSha256: ref.stdoutSha256, stdoutBytes: ref.stdoutBytes } : null,
      referenceProblem: refProblem,
      nano: { loaded: nano.loaded, exitCode: nano.exitCode, stdoutSha256: nano.stdoutSha256, stdoutBytes: nano.stdoutBytes, faulted: !!nano.faulted, enosys: !!nano.enosys, instructions: nano.instructions, wallMs: nano.wallMs, peakRamMb: nano.peakRamMb, stderrPreview: nano.stderrPreview },
      match: refProblem ? null : exitMatch && outMatch,
      exitMatch, outMatch, deterministic,
    });
  }
  out.syscalls = [...syscalls].sort((a, b) => a - b);
  out.metrics.maxInstructions = maxInstr;
  out.metrics.maxWallMs = maxWall;

  // ---- G2: startup ---------------------------------------------------------
  const smoke = out.tests.filter((t) => t.smoke);
  const started = out.tests.find((t) => t.nano.loaded === true && !t.nano.faulted);
  const notLoaded = out.tests.find((t) => t.nano.loaded !== true);
  const faulted = out.tests.find((t) => t.nano.faulted);
  if (notLoaded) gates.G2 = G("fail", `did not load on the ${attempt.kind === "elf-app" ? "RISC-V" : "wasm"} runner (test ${notLoaded.id}): ${oneLine(notLoaded.nano.stderrPreview)}`);
  else if (faulted) gates.G2 = G("fail", `faulted (test ${faulted.id}): ${oneLine(faulted.nano.stderrPreview)}`);
  else {
    const s = smoke.find((t) => !t.referenceProblem) || null;
    if (s && !s.exitMatch) gates.G2 = G("fail", `smoke test ${s.id} exits ${s.nano.exitCode} on nano, ${s.reference.exitCode} upstream: ${oneLine(s.nano.stderrPreview)}`);
    else if (!started) gates.G2 = G("fail", "no test started");
    else gates.G2 = G("pass", s ? `entry point loads; \`${s.argv.join(" ")}\` exits ${s.nano.exitCode} as upstream` : "entry point loads and runs");
  }

  // ---- G3: correctness -----------------------------------------------------
  const functional = out.tests.filter((t) => !t.smoke);
  if (functional.length === 0) gates.G3 = G("skip", "no functional fixture test supplied — smoke only, not eligible for a recipe PR");
  else {
    const badRef = functional.find((t) => t.referenceProblem);
    const wrong = functional.find((t) => t.match === false);
    const flaky = out.tests.find((t) => !t.deterministic);
    if (badRef) gates.G3 = G("fail", `test ${badRef.id} has no usable expectation: ${badRef.referenceProblem}`);
    else if (wrong) gates.G3 = G("fail", `test ${wrong.id} differs from upstream: ` + (wrong.exitMatch ? `stdout ${wrong.nano.stdoutBytes ?? "?"} bytes vs ${wrong.reference.stdoutBytes} upstream (sha256 differs)` : `exit ${wrong.nano.exitCode} vs ${wrong.reference.exitCode}`) + (wrong.nano.stderrPreview ? `; stderr: ${oneLine(wrong.nano.stderrPreview)}` : ""));
    else if (flaky) gates.G3 = G("fail", `test ${flaky.id} is not deterministic on nano (plain and trace runs differ)`);
    else gates.G3 = G("pass", `${functional.length} functional test${functional.length > 1 ? "s" : ""} match the upstream reference build byte for byte (exit code + stdout)`);
  }

  // ---- G4: compatibility ---------------------------------------------------
  if (attempt.kind === "elf-app") {
    // The catalog's own five-check gate on the primary evidence (ADR-0007: G0–G7 extend it).
    const supported = new Set((runtime.syscallsDoc.supported || []).map(Number));
    const outside = out.syscalls.filter((nr) => !supported.has(nr));
    if (enosys) gates.G4 = G("fail", "hit an unimplemented syscall (ENOSYS) in an exercised scenario");
    else if (outside.length) gates.G4 = G("fail", `uses syscalls outside the nano ${runtime.version} set: ${outside.join(", ")}`);
    else if (out.syscalls.length === 0) gates.G4 = G("fail", "trace pass observed no syscalls — coverage cannot be established");
    else {
      const primary = functional.find((t) => t.match) || out.tests.find((t) => t.match);
      let legacy = null;
      if (primary) {
        const verdict = { ...primary.nano, syscalls: Object.fromEntries(out.syscalls.map((n) => [n, 1])) };
        legacy = gate(verdict, { exitCode: primary.reference.exitCode, stdoutSha256: primary.reference.stdoutSha256, ...policy.budgets }, runtime.syscallsDoc);
      }
      gates.G4 = legacy && !legacy.ok
        ? G("fail", `catalog gate check ${legacy.check}: ${oneLine(legacy.reason)}`)
        : G("pass", `${out.syscalls.length} distinct syscalls exercised, all in the nano ${runtime.version} set; no ENOSYS` + (legacy ? "; catalog gate.mjs accepts" : ""));
    }
  } else {
    gates.G4 = G(v.warnings.length ? "warn" : "pass", v.warnings.length ? v.warnings.join("; ") : `all imports are implemented by the nano ${runtime.version} wasm runner`);
    if (gates.G4.status === "warn") gates.G4 = G("pass", `imports within the runner ABI; note: ${v.warnings.join("; ")}`);
  }

  // ---- G5: performance (budgets are calibration values; size is soft) ------
  const compressed = gzipSync(bytes, { level: 9 }).length;
  out.metrics.compressedBytes = compressed;
  const b = policy.budgets;
  if (budgetExceeded) gates.G5 = G("fail", "a test hit the harness hard budget cap (does not terminate in time)");
  else if (maxInstr > b.maxInstructions) gates.G5 = G("fail", `a test used ${maxInstr} instructions, budget ${b.maxInstructions}`);
  else if (compressed > b.maxCompressedBytes) gates.G5 = G("warn", `compressed size ${compressed} bytes exceeds the soft threshold ${b.maxCompressedBytes} — needs an explicit exception`);
  else gates.G5 = G("pass", `${compressed} bytes gzip` + (attempt.kind === "elf-app" ? `; max ${maxInstr} instructions, ${maxWall} ms` : `; max ${maxWall} ms wall`));

  // ---- G6: supply chain ----------------------------------------------------
  const pinnedToolchain = o.toolchain && o.toolchain.id && o.toolchain.id !== "local-unpinned";
  if (!o.lock) gates.G6 = G("fail", "no build lock");
  else if (o.lock.artifact.sha256 !== gotSha) gates.G6 = G("fail", "build lock names a different artifact");
  else if (!pinnedToolchain) gates.G6 = G("review", "built outside the pinned builder image — toolchain is not reproducible");
  else gates.G6 = G("pass", `artifact ${gotSha.slice(0, 12)}… bound to buildKey ${o.lock.buildKey.slice(0, 12)}… and qualificationKey ${o.lock.qualification.qualificationKey.slice(0, 12)}… (${policyTag(policy)}, toolchain ${o.toolchain.id}); built and qualified in separate environments`);

  gates.G7 = G("skip", "browser gate runs separately");
  return done();
}

function firstFailure(gates) {
  for (const g of ["G0", "G1", "G2", "G3", "G4", "G5", "G6"]) if (gates[g]?.status === "fail") return `${g}: ${gates[g].detail}`;
  if (gates.G3?.status === "skip") return "no functional test";
  return "";
}

const oneLine = (s) => String(s || "").trim().split("\n").filter(Boolean).slice(0, 2).join(" / ").slice(0, 240);
