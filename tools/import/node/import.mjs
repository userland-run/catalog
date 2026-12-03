// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// The local import pipeline — the same stages the Cloudflare workflow drives:
//
//   resolve → plan → reference attempt → build attempts → qualify → report
//
// State lives under <root>/.factory/:
//   store/                    object store (candidates/, fixtures/, attempts/)
//   imports/<key16>/          one directory per import key
//     import.json             the job record (same row shapes as the D1 schema)
//     report.json, report.md  compatibility report
//     recipe/<name>/…         the generated recipe of the selected candidate
//
// An import is identified by its import key, so submitting the same request
// twice returns the existing job instead of building again.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRef } from "../core/ref.mjs";
import { resolve as resolveSource } from "../core/resolve.mjs";
import { getPolicy, policyTag, classifyLicense } from "../core/policy.mjs";
import { plan, normalizeTests, choosePrimary } from "../core/plan.mjs";
import { buildScript, referenceScript, recipeToml, runJson, TARGETS } from "../core/templates.mjs";
import { importKey, makeLock, serializeLock, buildInputs, buildKey, testsDigest } from "../core/lock.mjs";
import { renderReport, TERMINAL } from "../core/report.mjs";
import { FsStore, sha256Bytes } from "./store-fs.mjs";
import { ensureRuntime, loadRuntimeLock, stageRuntime } from "./runtime.mjs";
import { imageToolchain, runInContainer, DEFAULT_IMAGE } from "./docker.mjs";
import { qualifyAttempt } from "./qualify.mjs";
import { REQUEST_SCHEMA } from "./executor.mjs";
import { triage, knowledgeDigest } from "../core/triage/index.mjs";
import { gatherEvidence } from "../core/triage/evidence.mjs";
import { profilesFor } from "../engines/profiles.mjs";
import "../core/triage/extractors.mjs";

export const CATALOG_ROOT = pathResolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function factoryPaths(root = CATALOG_ROOT) {
  // FACTORY_HOME relocates all working state (object store, job records,
  // staged runtime) — e.g. onto a local disk when the checkout is on removable
  // or network storage. Default: <catalog>/.factory (gitignored).
  const base = process.env.FACTORY_HOME ? pathResolve(process.env.FACTORY_HOME) : join(root, ".factory");
  return { base, store: join(base, "store"), imports: join(base, "imports"), jobs: join(base, "jobs"), runtime: join(base, "runtime") };
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + "\n"); };

export function loadImport(key, root = CATALOG_ROOT) {
  const { imports } = factoryPaths(root);
  const dir = join(imports, key.slice(0, 16));
  return existsSync(join(dir, "import.json")) ? { dir, record: readJson(join(dir, "import.json")) } : null;
}

/**
 * Run (or resume) an import.
 * @param {string} refString
 * @param {object} opts
 *   tests, fixturesDir     operator test specs and the directory their fixture paths are relative to
 *   bin, goPackage, targets, features, noDefaultFeatures, cargoPackage, name, topics
 *   policy                 policy id (default balanced-v1)
 *   image                  builder image
 *   force                  re-run even if a finished job exists for this key
 *   select                 target to select instead of the default order
 *   allTargets             keep building after the first qualified target (measurements)
 *   forceEngines           engines to attempt even if triage rules them out
 *   root                   catalog root (default: this checkout)
 *   log                    (line) => void
 */
export async function runImport(refString, opts = {}) {
  const log = opts.log || (() => {});
  const root = opts.root || CATALOG_ROOT;
  const paths = factoryPaths(root);
  const store = new FsStore(paths.store);
  const policy = getPolicy(opts.policy);
  const now = () => new Date().toISOString();

  // ---- resolve -------------------------------------------------------------
  const ref = parseRef(refString);
  log(`resolving ${refString}`);
  const resolved = await resolveSource(ref, { githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN, fetchFn: opts.fetchFn });
  const name = opts.name || resolved.name;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw Object.assign(new Error(`bad recipe name ${JSON.stringify(name)}`), { code: "invalid-name" });

  // ---- runtime + triage + plan ----------------------------------------------
  const rlock = loadRuntimeLock(join(root, "tools", "nano-runtime.lock.json"));
  // Feasibility triage (ADR-0018): which engines can this app run on? Static
  // evidence only — no container has been started yet.
  const profiles = profilesFor(rlock);
  const evidence = await gatherEvidence(resolved, { fetchFn: opts.fetchFn, githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const tri = triage({ resolved, evidence, profiles });
  for (const e of tri.engines) log(`triage ${e.engine}: ${e.verdict}${e.reasons.length ? ` — ${e.reasons.map((r) => r.detail).join("; ")}` : ""}`);
  const prebuiltVerified = (resolved.prebuilt || []).filter((p) => /^[0-9a-f]{64}$/.test(p.sha256 || ""));
  const p = plan(resolved, policy, {
    triage: tri, force: opts.forceEngines, bin: opts.bin, goPackage: opts.goPackage, targets: opts.targets,
    features: opts.features, noDefaultFeatures: opts.noDefaultFeatures, cargoPackage: opts.cargoPackage,
    prebuiltVerified,
  });
  const { tests, primary } = normalizeTests(opts.tests || [], p.bin, policy);
  const targets = [...new Set([...p.attempts.map((a) => a.target), ...p.skipped.map((s) => s.target)])];
  // Fixtures → content-addressed store (their hashes are part of the job identity).
  const fixtureHashes = {};
  for (const t of tests) for (const f of t.fixtures) {
    if (fixtureHashes[f.from]) continue;
    const src = pathResolve(opts.fixturesDir || ".", f.from);
    if (!existsSync(src)) throw Object.assign(new Error(`fixture not found: ${src}`), { code: "invalid-test" });
    fixtureHashes[f.from] = (await store.putCas("fixtures", readFileSync(src))).sha256;
  }
  const key = await importKey({
    requested: resolved.requested, resolved, targets, policy,
    testsDigest: await testsDigest(tests, fixtureHashes),
    options: { name, bin: p.bin, goPackage: opts.goPackage ?? null, cargoPackage: opts.cargoPackage ?? null, features: opts.features ?? null, noDefaultFeatures: !!opts.noDefaultFeatures, forceEngines: opts.forceEngines ?? null, allTargets: !!opts.allTargets },
    knowledge: await knowledgeDigest(profiles),
  });
  const dir = join(paths.imports, key.slice(0, 16));
  const recordPath = join(dir, "import.json");

  // ---- idempotency ---------------------------------------------------------
  if (existsSync(recordPath) && !opts.force) {
    const prior = readJson(recordPath);
    if (prior.importKey === key && (TERMINAL.has(prior.status) || prior.status === "awaiting-review")) {
      log(`import ${key.slice(0, 16)} already ${prior.status} — reusing (use --force to rebuild)`);
      return { reused: true, dir, record: prior, report: existsSync(join(dir, "report.json")) ? readJson(join(dir, "report.json")) : null };
    }
  }

  const generation = existsSync(recordPath) ? (readJson(recordPath).generation || 0) + 1 : 1;
  const record = {
    id: key.slice(0, 16), importKey: key, source: resolved.requested, name, version: resolved.version,
    policy: policyTag(policy), status: "resolving", generation, createdAt: now(), updatedAt: now(),
    attempts: [],
  };
  const save = (status) => { if (status) record.status = status; record.updatedAt = now(); writeJson(recordPath, record); };
  save("planning");

  const license = classifyLicense(resolved.license, policy);
  const report = {
    schema: 1, app: name, version: resolved.version, requested: resolved.requested, importKey: key,
    resolved: { source: resolved.source, license: resolved.license, repository: resolved.repository },
    license, policy: policyTag(policy), notes: [...(resolved.notes || []), ...tri.notes],
    triage: tri.engines, attempts: [], skipped: p.skipped, status: "incompatible", selected: null,
  };
  const finish = (status) => {
    report.status = status;
    writeJson(join(dir, "report.json"), report);
    writeFileSync(join(dir, "report.md"), renderReport(report));
    save(status);
    return { reused: false, dir, record, report };
  };

  if (p.attempts.length === 0) {
    report.notes.push("no build was attempted: the triage found no viable engine (see the triage table for what each engine lacks)");
    report.failure = { class: "no-viable-engine" };
    return finish("incompatible");
  }

  // ---- toolchain + runtime -------------------------------------------------
  const image = opts.image || DEFAULT_IMAGE;
  const toolchain = await imageToolchain(image);
  const elfRt = await ensureRuntime(rlock.elf, ["nano.min.wasm", "nano.trace.wasm", "nano-syscalls.json"], { lock: rlock });
  await stageRuntime(paths.runtime, { lock: rlock });
  const runtime = {
    version: rlock.elf, digest: elfRt.digest, files: elfRt.files, release: rlock.releases[rlock.wasm],
    syscallsDoc: readJson(elfRt.files["nano-syscalls.json"]), wasmDir: paths.runtime,
  };
  report.runtime = { version: runtime.version, digest: runtime.digest };
  report.toolchain = { id: toolchain.id, digest: toolchain.digest, image: toolchain.image };

  const limits = policy.limits;
  const attemptId = (tag) => `${key.slice(0, 16)}-${tag}-g${generation}`;
  const containerLog = (line) => { if (opts.verbose) process.stderr.write(line); };

  // ---- reference attempt (oracle) ------------------------------------------
  save("building");
  const refTests = tests.map((t) => ({ ...t, fixtures: t.fixtures.map((f) => ({ to: f.to, sha256: fixtureHashes[f.from] })) }));
  const refBase = p.attempts.find((a) => a.strategy !== "prebuilt") || null;
  let reference = {}, referenceInfo = null;
  if (refBase) {
    log(`reference build (${resolved.ecosystem}, native)`);
    const refReq = {
      schema: REQUEST_SCHEMA, attemptId: attemptId("ref"), fencing: generation, kind: "reference", name, bin: p.bin,
      files: { "reference.sh": referenceScript({ ...refBase, ecosystem: resolved.ecosystem }) },
      tests: refTests, limits,
    };
    const rr = await runInContainer(refReq, store, { image, jobDir: paths.jobs, onLog: containerLog });
    record.attempts.push({ id: refReq.attemptId, kind: "reference", status: rr.status, failure: rr.failure || null, logKey: rr.logKey, durationMs: rr.durationMs });
    if (rr.status === "built") {
      for (const r of rr.reference) reference[r.id] = r;
      referenceInfo = { attemptId: refReq.attemptId, binarySha256: rr.referenceBinarySha256, toolchain: rr.toolchain?.digest || null };
      log(`reference: ${rr.reference.map((r) => `${r.id}=exit ${r.exitCode}/${r.stdoutBytes}B`).join(", ")}`);
    } else {
      report.notes.push(`reference build ${rr.status}: ${rr.failure?.class || ""} — ${rr.failure?.detail || ""}. Without a reference no test has an expectation.`);
      log(`reference build ${rr.status}: ${rr.failure?.class} ${rr.failure?.detail || ""}`);
    }
    save();
  } else {
    report.notes.push("only a prebuilt candidate was planned; there is no source build to derive a reference from");
  }

  // ---- build + qualify each attempt ----------------------------------------
  for (const a of p.attempts) {
    const id = attemptId(`b${a.index}`);
    const entry = { target: a.target, strategy: a.strategy, kind: a.kind, status: "failed", reason: "" };
    report.attempts.push(entry);
    const files = {
      "build.sh": buildScript({ ...a, generatedBy: resolved.requested }),
      "recipe.toml": recipeToml({ name, version: resolved.version, target: a.target, license: resolved.license, source: a.source, repository: resolved.repository, bin: p.bin, topics: opts.topics || [], requested: resolved.requested }),
    };
    entry.buildKey = await buildKey(buildInputs({ attempt: a, toolchain, policy }));
    log(`build ${a.target} (${a.strategy})`);
    const br = await runInContainer({ schema: REQUEST_SCHEMA, attemptId: id, fencing: generation, kind: "build", name, bin: p.bin, files, limits }, store, { image, jobDir: paths.jobs, onLog: containerLog });
    const row = { id, kind: "build", target: a.target, strategy: a.strategy, buildKey: entry.buildKey, status: br.status, failure: br.failure || null, artifactSha256: br.artifactSha256 || null, logKey: br.logKey, durationMs: br.durationMs };
    record.attempts.push(row);
    save();
    if (br.status !== "built") {
      entry.status = br.failure?.class === "unsupported-target" || br.failure?.class === "c-dependency" ? "incompatible" : "failed";
      entry.reason = `build ${br.status}: ${br.failure?.class || "unknown"} — ${br.failure?.detail || ""}`;
      entry.failure = br.failure || null;
      log(`  ${entry.reason}`);
      continue;
    }

    // The qualifier reads the candidate from the store by hash — never from the builder's workspace.
    const artifactPath = store.path(`candidates/${br.artifactSha256}`);
    entry.artifact = { sha256: br.artifactSha256, size: br.artifactSize };
    save("qualifying");
    const lock = await makeLock({
      name, version: resolved.version, requested: resolved.requested, resolved, attempt: a,
      toolchain: { id: toolchain.id, digest: toolchain.digest, versions: toolchain.versions, image: toolchain.image },
      policy, runtime, tests, fixtureHashes, artifact: { sha256: br.artifactSha256, size: br.artifactSize }, reference: referenceInfo,
    });
    log(`qualify ${a.target} (${br.artifactSha256.slice(0, 12)}…, ${br.artifactSize} bytes)`);
    const q = await qualifyAttempt({
      attempt: a, artifactPath, artifactSha256: br.artifactSha256, tests, fixturesDir: pathResolve(opts.fixturesDir || "."),
      reference, runtime, policy, resolved, lock, toolchain,
    });
    Object.assign(entry, { status: q.status, reason: q.reason, gates: q.gates, tests: q.tests, syscalls: q.syscalls, imports: q.imports, metrics: q.metrics });
    row.qualification = { qualificationKey: lock.qualification.qualificationKey, verdict: q.status, runtimeDigest: runtime.digest };
    entry.files = files;
    entry.lock = lock;
    log(`  ${q.status}${q.reason ? ` — ${q.reason}` : ""}`);
    save("building");
    // One runner per app version (ADR-0016): once a target qualifies, the
    // remaining ones would only cost containers. Record them as not needed.
    if (q.status === "qualified" && !opts.allTargets && !opts.select) {
      for (const rest of p.attempts.filter((x) => x.index > a.index))
        report.attempts.push({ target: rest.target, strategy: rest.strategy, kind: rest.kind, status: "skipped", reason: `not built: ${a.target} qualified first` });
      break;
    }
  }

  // ---- select --------------------------------------------------------------
  const qualified = report.attempts.filter((a) => a.status === "qualified");
  let selected = null;
  if (opts.select) {
    selected = qualified.find((a) => a.target === opts.select) || null;
    if (!selected) report.notes.push(`requested target ${opts.select} did not qualify`);
  } else selected = qualified[0] || null;

  if (selected) {
    report.selected = { target: selected.target, reason: opts.select ? "operator choice" : `first target to qualify in triage order (${policyTag(policy)})` };
    const recipeDir = join(dir, "recipe", name);
    rmSync(join(dir, "recipe"), { recursive: true, force: true });
    mkdirSync(join(recipeDir, "test"), { recursive: true });
    writeFileSync(join(recipeDir, "recipe.toml"), selected.files["recipe.toml"]);
    writeFileSync(join(recipeDir, "build.sh"), selected.files["build.sh"]);
    chmodSync(join(recipeDir, "build.sh"), 0o755);
    writeFileSync(join(recipeDir, "build.lock.json"), serializeLock(selected.lock));
    const t = tests[choosePrimary(tests, reference)] || tests[primary];
    const tr = selected.tests.find((x) => x.id === t.id);
    writeFileSync(join(recipeDir, "test", "run.json"), runJson({ test: { ...t, env: { LANG: "C" } }, expect: { exitCode: tr.reference.exitCode, stdoutSha256: tr.reference.stdoutSha256 }, budgets: policy.budgets }));
    // Every test the candidate was qualified with, plus its expectation, so the
    // qualification can be reproduced from the recipe alone.
    writeJson(join(recipeDir, "test", "factory-tests.json"), {
      _comment: "Tests this recipe was qualified with by the import factory. Expectations are the upstream reference build's exit code and stdout sha256, not nano's output. run.json holds the one the catalog pipeline checks: the functional test with the most upstream output.",
      tests: tests.map((x) => { const r = selected.tests.find((y) => y.id === x.id); return { ...x, expect: { exitCode: r.reference?.exitCode, stdoutSha256: r.reference?.stdoutSha256 } }; }),
    });
    for (const f of new Set(tests.flatMap((x) => x.fixtures.map((y) => y.from)))) {
      const dest = join(recipeDir, "test", f);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(pathResolve(opts.fixturesDir || ".", f), dest);
    }
  }
  // Generated file contents and locks stay out of the JSON report (they are on disk).
  for (const a of report.attempts) { delete a.files; if (a.lock) { a.qualificationKey = a.lock.qualification.qualificationKey; delete a.lock; } }

  if (selected) return finish("awaiting-review");
  if (report.attempts.some((a) => a.status === "smoke-only")) {
    report.notes.push("a candidate builds and starts, but no functional fixture test was supplied; add --tests to qualify it");
    return finish("incompatible");
  }
  const allInfra = report.attempts.every((a) => a.status === "failed" && a.failure?.retryable);
  return finish(allInfra ? "failed" : "incompatible");
}

/** Copy the generated recipe of a finished import into recipes/<name>. */
export function writeRecipe(result, { root = CATALOG_ROOT, force = false } = {}) {
  const name = result.record.name;
  const src = join(result.dir, "recipe", name);
  if (!existsSync(src)) throw Object.assign(new Error("this import has no qualified recipe to write"), { code: "not-qualified" });
  const dest = join(root, "recipes", name);
  if (existsSync(dest) && !force) throw Object.assign(new Error(`recipes/${name} already exists (use --force to replace it)`), { code: "exists" });
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true });
  return dest;
}

export { sha256Bytes, TARGETS };
