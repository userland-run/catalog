// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// The import pipeline as driven by the durable workflow (spec §10):
//
//   resolve → plan → reference attempt → build attempts → qualify → report → propose PR
//
// It is written against a small `step` interface (do / waitForEvent / sleep)
// so the Cloudflare Workflow is a thin shell around it and the same code runs
// under the unit tests with an in-process step driver.
//
// Rules it keeps:
//   - step results are small: keys and ids only; payloads live in R2;
//   - every D1 write is conditional, so a replayed step is harmless;
//   - a build's outcome comes from the recorded attempt row and the stored
//     result object, never from an in-memory assumption;
//   - nothing here builds, signs or publishes: the end state is a pull request
//     (ADR-0009). Release is the catalog's existing workflow (ADR-0008).
//
// deps:
//   startAttempt(role, request, callback)   start a container ("builder" | "qualifier")
//   proposePr({importId, name, version, files, title, body}) → url
//   fetchFn                                 fetch used for source resolution
//   runtimeLock                             parsed tools/nano-runtime.lock.json
//   toolchain                               { id, digest } of the deployed builder image

import { parseRef } from "../../tools/import/core/ref.mjs";
import { resolve as resolveSource } from "../../tools/import/core/resolve.mjs";
import { getPolicy, policyTag, classifyLicense } from "../../tools/import/core/policy.mjs";
import { plan, normalizeTests, choosePrimary } from "../../tools/import/core/plan.mjs";
import { buildScript, referenceScript, recipeToml, runJson } from "../../tools/import/core/templates.mjs";
import { importKey, buildInputs, buildKey, serializeLock, runtimeDigestOf } from "../../tools/import/core/lock.mjs";
import { renderReport } from "../../tools/import/core/report.mjs";
import { triage, knowledgeDigest } from "../../tools/import/core/triage/index.mjs";
import { gatherEvidence } from "../../tools/import/core/triage/evidence.mjs";
import "../../tools/import/core/triage/extractors.mjs";
import { profilesFor, runtimeVersionsOf } from "../../tools/import/engines/profiles.mjs";
import { TARGET_ENGINE } from "../../tools/import/core/triage/index.mjs";

// Failure classes that are a property of (app version × engine × toolchain ×
// runtime): learned, so an identical rebuild is never attempted again.
const LEARNABLE = new Set(["unsupported-target", "c-dependency", "allocator", "toolchain-limit", "compile-error"]);
import * as db from "./db.mjs";
import { mintAttemptToken } from "./auth.mjs";

// Resolution/planning outcomes that are properties of the request, not of the
// infrastructure: they end the import as "incompatible" and are never retried.
const DETERMINISTIC = new Set([
  "invalid-ref", "not-found", "no-release", "not-a-tag", "unsupported-build-system", "no-binary", "invalid-name",
  "ambiguous-binary", "invalid-binary", "unknown-binary", "unknown-target", "unsupported-ecosystem", "invalid-test",
]);

const putJson = (env, key, v) => env.STAGING.put(key, JSON.stringify(v));
const getJson = async (env, key) => { const o = await env.STAGING.get(key); return o ? JSON.parse(await o.text()) : null; };

export async function runImportPipeline(env, { importId, generation }, step, deps) {
  const current = async () => {
    const row = await db.getImport(env.DB, importId);
    // A retry or cancel bumped the generation: this workflow instance is obsolete.
    return row && row.generation === generation ? row : null;
  };
  const stop = async (to, cls, detail) => {
    const row = await current();
    if (!row) return { status: "superseded" };
    await db.transition(env.DB, importId, row.status, to, { failure_class: cls ?? null, failure_detail: detail ? String(detail).slice(0, 500) : null });
    await db.audit(env.DB, { actor: "factory", importId, event: to, detail: cls ? `${cls}: ${detail || ""}` : null });
    return { status: to };
  };

  try {
    // ---- resolve ------------------------------------------------------------
    const res = await step.do("resolve", async () => {
      const row = await current();
      if (!row) return { superseded: true };
      await db.transition(env.DB, importId, "submitted", "resolving");
      const options = JSON.parse(row.options_json);
      try {
        const resolved = await resolveSource(parseRef(options.source), { githubToken: env.GITHUB_TOKEN, fetchFn: deps.fetchFn });
        if (options.name) resolved.name = options.name;
        const key = `locks/${importId}-g${generation}.json`;
        await putJson(env, key, resolved);
        await db.transition(env.DB, importId, "resolving", "planning", { name: resolved.name, version: resolved.version, resolved_lock_key: key });
        return { key };
      } catch (e) {
        if (DETERMINISTIC.has(e?.code)) return { incompatible: { cls: e.code, detail: e.message } };
        throw e; // transient (rate limit, upstream error): the step is retried
      }
    });
    if (res.superseded) return { status: "superseded" };
    if (res.incompatible) return stop("incompatible", res.incompatible.cls, res.incompatible.detail);

    // ---- triage (ADR-0018): per-engine feasibility, no container -------------
    const profiles = profilesFor(deps.runtimeLock);
    const runtimeVersions = runtimeVersionsOf(deps.runtimeLock);
    const triaged = await step.do("triage", async () => {
      const row = await current();
      if (!row) return { superseded: true };
      const resolved = await getJson(env, res.key);
      const evidence = await gatherEvidence(resolved, { fetchFn: deps.fetchFn, githubToken: env.GITHUB_TOKEN });
      const learned = await db.learnedRulesFor(env.DB, resolved, { toolchainDigest: deps.toolchain.digest, runtimeVersions });
      const t = triage({ resolved, evidence, profiles, learned });
      const key = `triage/${importId}-g${generation}.json`;
      await putJson(env, key, t);
      await db.recordTriage(env.DB, { importId, generation, app: `${resolved.name} ${resolved.version}`, triage: t, runtimeVersions });
      return { key };
    });
    if (triaged.superseded) return { status: "superseded" };

    // ---- plan ---------------------------------------------------------------
    const planned = await step.do("plan", async () => {
      const row = await current();
      if (!row) return { superseded: true };
      const options = JSON.parse(row.options_json);
      const resolved = await getJson(env, res.key);
      const tri = await getJson(env, triaged.key);
      const policy = getPolicy(options.policyId);
      try {
        const p = plan(resolved, policy, {
          triage: tri, force: options.forceEngines, bin: options.bin, goPackage: options.goPackage, targets: options.targets,
          features: options.features, noDefaultFeatures: options.noDefaultFeatures, cargoPackage: options.cargoPackage,
          prebuiltVerified: (resolved.prebuilt || []).filter((x) => /^[0-9a-f]{64}$/.test(x.sha256 || "")),
        });
        const { tests, primary } = normalizeTests(options.tests || [], p.bin, policy);
        const hashes = options.fixtureHashes || {};
        for (const t of tests) for (const f of t.fixtures) if (!hashes[f.from]) throw Object.assign(new Error(`test ${t.id} references fixture ${f.from}, which was not uploaded`), { code: "invalid-test" });
        const targets = [...new Set([...p.attempts.map((a) => a.target), ...p.skipped.map((s) => s.target)])];
        const key = `plans/${importId}-g${generation}.json`;
        await putJson(env, key, { ...p, tests, primary, fixtureHashes: hashes, name: resolved.name, importKey: await importKey({ requested: resolved.requested, resolved, targets, policy, knowledge: await knowledgeDigest(profiles) }) });
        return { key, attempts: p.attempts.length };
      } catch (e) {
        if (DETERMINISTIC.has(e?.code)) return { incompatible: { cls: e.code, detail: e.message } };
        throw e;
      }
    });
    if (planned.superseded) return { status: "superseded" };
    if (planned.incompatible) return stop("incompatible", planned.incompatible.cls, planned.incompatible.detail);

    const resolved = await getJson(env, res.key);
    const P = await getJson(env, planned.key);
    const row0 = await current();
    if (!row0) return { status: "superseded" };
    const options = JSON.parse(row0.options_json);
    const policy = getPolicy(options.policyId);
    const limits = policy.limits;
    const name = P.name;
    const elfRelease = deps.runtimeLock.releases[deps.runtimeLock.elf];
    const runtime = { version: deps.runtimeLock.elf, digest: await runtimeDigestOf(elfRelease) };
    const refTests = P.tests.map((t) => ({ ...t, fixtures: t.fixtures.map((f) => ({ from: f.from, to: f.to, sha256: P.fixtureHashes[f.from] })) }));
    const license = classifyLicense(resolved.license, policy);

    const report = {
      schema: 1, app: name, version: resolved.version, requested: resolved.requested, importKey: P.importKey,
      resolved: { source: resolved.source, license: resolved.license, repository: resolved.repository },
      license, policy: policyTag(policy), runtime, toolchain: deps.toolchain, notes: [...(resolved.notes || []), ...(P.triage?.notes || [])],
      triage: P.triage?.engines || [], attempts: [], skipped: P.skipped, status: "incompatible", selected: null,
    };
    const finishReport = async (status) => {
      report.status = status;
      const key = `reports/${importId}.json`;
      await putJson(env, key, report);
      await env.STAGING.put(`reports/${importId}.md`, renderReport(report));
      await db.setImportFields(env.DB, importId, { report_key: key });
    };

    if (P.attempts.length === 0) {
      report.notes.push("no build was attempted: the triage found no viable engine (see the triage table for what each engine lacks)");
      await step.do("report", () => finishReport("incompatible").then(() => ({ ok: true })));
      return stop("incompatible", "no-viable-engine", P.skipped.map((s) => `${s.target}: ${s.reason} — ${s.detail}`).join("; "));
    }
    await step.do("to-building", async () => ({ moved: await db.transition(env.DB, importId, "planning", "building") }));

    // ---- one attempt: schedule, start, wait for the recorded outcome ---------
    const runAttempt = async (tag, role, kind, extra, request) => {
      const id = `${importId}-${tag}-g${generation}`;
      // Lease: the wall limit plus slack for image pull, upload and test runs.
      const leaseSeconds = deps.leaseSeconds ?? limits.wallSeconds + 600;
      // Global admission: at most BUILD_CONCURRENCY builds at a time.
      for (let i = 0; i < 240; i++) {
        const free = await step.do(`admit-${tag}-${i}`, async () => {
          if (await db.getAttempt(env.DB, id)) return true; // already scheduled by an earlier run of this step
          return (await db.countRunningBuilds(env.DB)) < Number(env.BUILD_CONCURRENCY || 3);
        });
        if (free) break;
        await step.sleep(`wait-capacity-${tag}-${i}`, "30 seconds");
      }
      await step.do(`start-${tag}`, async () => {
        if (!(await current())) return { superseded: true };
        const fresh = await db.scheduleAttempt(env.DB, { id, importId, kind, fencing: generation, ...extra }, leaseSeconds);
        if (!fresh) return { already: true }; // replayed step: the container was already started
        const token = await mintAttemptToken(env, id, generation, leaseSeconds);
        await deps.startAttempt(role, { ...request, attemptId: id, fencing: generation }, { url: `${env.PUBLIC_URL.replace(/\/$/, "")}/internal/attempts/${id}`, token });
        await db.markAttemptRunning(env.DB, id, generation);
        return { started: true };
      });
      // Wait for the callback; on every timeout reconcile from durable state so
      // a lost callback or an evicted container still ends the attempt.
      for (let i = 0; i < 400; i++) {
        const a = await step.do(`poll-${tag}-${i}`, async () => {
          await db.expireLeases(env.DB, importId);
          const r = await db.getAttempt(env.DB, id);
          return r ? { status: r.status } : { status: "missing" };
        });
        if (!["scheduled", "running"].includes(a.status)) break;
        try { await step.waitForEvent(`result-${tag}-${i}`, { type: "attempt-result", timeout: "2 minutes" }); } catch { /* timeout → poll again */ }
      }
      const rowA = await db.getAttempt(env.DB, id);
      const result = rowA?.status === "built" ? await getJson(env, `attempts/${id}/result.json`) : null;
      return { id, row: rowA, result };
    };

    // ---- reference (oracle) ---------------------------------------------------
    const refBase = P.attempts.find((a) => a.strategy !== "prebuilt") || null;
    let reference = {}, referenceInfo = null;
    if (refBase) {
      const r = await runAttempt("ref", "builder", "reference", {}, {
        schema: 1, kind: "reference", name, bin: P.bin, limits, tests: refTests,
        files: { "reference.sh": referenceScript({ ...refBase, ecosystem: resolved.ecosystem }) },
      });
      if (r.result) {
        for (const x of r.result.reference || []) reference[x.id] = x;
        referenceInfo = { attemptId: r.id, binarySha256: r.result.referenceBinarySha256, toolchain: r.result.toolchain?.digest || null };
      } else report.notes.push(`reference build ${r.row?.status}: ${r.row?.failure_class || ""} — ${r.row?.failure_detail || ""}. Without a reference no test has an expectation.`);
    } else report.notes.push("only a prebuilt candidate was planned; there is no source build to derive a reference from");

    // ---- build → qualify, one engine at a time ----------------------------------
    // Attempts come in triage order (most likely, then cheapest first). Once one
    // qualifies, building the rest would only cost containers (ADR-0016, ADR-0018).
    const built = [];
    let movedToQualifying = false;
    for (const a of P.attempts) {
      const winner = built.find((b) => b.entry.status === "qualified");
      if (winner) {
        report.attempts.push({ target: a.target, strategy: a.strategy, kind: a.kind, status: "skipped", reason: `not built: ${winner.a.target} qualified first` });
        continue;
      }
      const entry = { target: a.target, strategy: a.strategy, kind: a.kind, status: "failed", reason: "" };
      report.attempts.push(entry);
      const files = {
        "build.sh": buildScript({ ...a, generatedBy: resolved.requested }),
        "recipe.toml": recipeToml({ name, version: resolved.version, target: a.target, license: resolved.license, source: a.source, repository: resolved.repository, bin: P.bin, requested: resolved.requested }),
      };
      entry.buildKey = await buildKey(buildInputs({ attempt: a, toolchain: deps.toolchain, policy }));
      const r = await runAttempt(`b${a.index}`, "builder", "build", { target: a.target, strategy: a.strategy, buildKey: entry.buildKey }, { schema: 1, kind: "build", name, bin: P.bin, limits, files });
      if (!r.result) {
        const cls = r.row?.failure_class || "unknown";
        entry.status = cls === "unsupported-target" || cls === "c-dependency" || cls === "allocator" || cls === "toolchain-limit" ? "incompatible" : "failed";
        entry.reason = `build ${r.row?.status}: ${cls} — ${r.row?.failure_detail || ""}`;
        entry.failure = { class: cls, retryable: !!r.row?.retryable };
        // Learn from a deterministic failure (ADR-0018): this exact app version
        // is never rebuilt for this engine with this toolchain and runtime, and
        // a dependency the log names becomes a proposed knowledge rule.
        if (LEARNABLE.has(cls) && !r.row?.retryable) {
          const learned = await step.do(`learn-b${a.index}`, async () => {
            const full = await getJson(env, `attempts/${r.id}/result.json`);
            const culprit = full?.failure?.culprit || null;
            const engine = TARGET_ENGINE[a.target];
            await db.recordLearned(env.DB, {
              ecosystem: resolved.ecosystem, package: resolved.name, version: resolved.version, engine,
              toolchainDigest: deps.toolchain.digest, runtimeVersion: runtimeVersions[engine], failureClass: cls,
              reason: r.row?.failure_detail || cls, culprit: culprit ? `${culprit.package}@${culprit.version}` : null, importId,
            });
            return { culprit };
          });
          if (learned.culprit) {
            entry.culprit = learned.culprit;
            report.proposedRules = [...(report.proposedRules || []), {
              ecosystem: learned.culprit.ecosystem, package: learned.culprit.package, versions: [learned.culprit.version], scope: "dependency",
              engine: TARGET_ENGINE[a.target], effect: "blocked", reason: `${cls}: ${r.row?.failure_detail || ""}`.slice(0, 300),
              evidence: [{ app: `${name} ${resolved.version}`, import: importId }],
            }];
          }
        }
        continue;
      }
      entry.artifact = { sha256: r.result.artifactSha256, size: r.result.artifactSize };
      const b = { a, entry, files, result: r.result };
      built.push(b);

      // Qualify in an independent environment (the qualifier container).
      if (!movedToQualifying) {
        await step.do("to-qualifying", async () => ({ moved: await db.transition(env.DB, importId, "building", "qualifying") }));
        movedToQualifying = true;
      }
      const rq = await runAttempt(`q${b.a.index}`, "qualifier", "qualify", { target: b.a.target, strategy: b.a.strategy, buildKey: b.entry.buildKey }, {
        schema: 1, kind: "qualify", name, bin: P.bin, limits, artifactSha256: b.result.artifactSha256,
        attempt: b.a, resolved, tests: refTests, reference, referenceInfo, policyId: policy.id,
        // The toolchain identity comes from the builder's own result, cross-checked
        // against the deployed image the control plane knows.
        toolchain: b.result.toolchain?.digest === deps.toolchain.digest ? b.result.toolchain : { id: "unverified", digest: b.result.toolchain?.digest || "" },
      });
      const q = rq.result?.qualification;
      if (!q) { b.entry.status = "failed"; b.entry.reason = `qualification ${rq.row?.status}: ${rq.row?.failure_class || ""} — ${rq.row?.failure_detail || ""}`; b.entry.failure = { class: rq.row?.failure_class || "executor", retryable: true }; continue; }
      Object.assign(b.entry, { status: q.status, reason: q.reason, gates: q.gates, tests: q.tests, syscalls: q.syscalls, imports: q.imports, metrics: q.metrics, qualificationKey: q.lock.qualification.qualificationKey });
      b.lock = q.lock;
      await step.do(`record-q${b.a.index}`, async () => {
        await db.recordQualification(env.DB, { attemptId: rq.id, qualificationKey: q.lock.qualification.qualificationKey, artifactSha256: b.result.artifactSha256, runtimeDigest: q.runtime.digest, verdict: q.status, reportKey: `attempts/${rq.id}/result.json` });
        return { ok: true };
      });
    }

    // ---- select + report ---------------------------------------------------------
    const qualified = built.filter((b) => b.entry.status === "qualified");
    const sel = qualified[0] || null;
    if (sel) report.selected = { target: sel.a.target, reason: `first target to qualify in triage order (${policyTag(policy)})` };
    if (!sel && report.attempts.some((a) => a.status === "smoke-only")) report.notes.push("a candidate builds and starts, but no functional fixture test was supplied");
    await step.do("report", () => finishReport(sel ? "awaiting-review" : "incompatible").then(() => ({ ok: true })));

    if (!sel) {
      const infra = report.attempts.length > 0 && report.attempts.every((a) => a.status === "failed" && a.failure?.retryable);
      const first = report.attempts[0];
      return stop(infra ? "failed" : "incompatible", infra ? "executor" : (first?.failure?.class || "not-qualified"), first?.reason || "no candidate qualified");
    }

    // ---- propose the recipe as a pull request --------------------------------------
    const pr = await step.do("propose-recipe", async () => {
      const row = await current();
      if (!row) return { superseded: true };
      if (row.pr_url) return { url: row.pr_url };
      const t = P.tests[choosePrimary(P.tests, reference)] || P.tests[P.primary];
      const tr = sel.entry.tests.find((x) => x.id === t.id);
      const base = `recipes/${name}`;
      const files = {
        [`${base}/recipe.toml`]: sel.files["recipe.toml"],
        [`${base}/build.sh`]: { content: sel.files["build.sh"], mode: "100755" },
        [`${base}/build.lock.json`]: serializeLock(sel.lock),
        [`${base}/test/run.json`]: runJson({ test: { ...t, env: { LANG: "C" } }, expect: { exitCode: tr.reference.exitCode, stdoutSha256: tr.reference.stdoutSha256 }, budgets: policy.budgets }),
        [`${base}/test/factory-tests.json`]: JSON.stringify({
          _comment: "Tests this recipe was qualified with by the import factory. Expectations are the upstream reference build's exit code and stdout sha256, not nano's output.",
          tests: P.tests.map((x) => { const r = sel.entry.tests.find((y) => y.id === x.id); return { ...x, expect: { exitCode: r?.reference?.exitCode, stdoutSha256: r?.reference?.stdoutSha256 } }; }),
        }, null, 2) + "\n",
      };
      for (const f of new Set(P.tests.flatMap((x) => x.fixtures.map((y) => y.from)))) {
        const obj = await env.STAGING.get(`fixtures/${P.fixtureHashes[f]}`);
        files[`${base}/test/${f}`] = { bytes: new Uint8Array(await obj.arrayBuffer()) };
      }
      // Without a PR token (not configured yet) the qualified recipe is staged
      // in R2 instead, and the import still waits for review: the build and
      // qualification work is kept, not thrown away as a failure.
      if (!deps.canProposePr || deps.canProposePr()) {
        const url = await deps.proposePr({ importId, name, version: resolved.version, files, title: `recipes: add ${name} ${resolved.version} (${sel.a.target})`, body: renderReport(report) });
        await db.setImportFields(env.DB, importId, { pr_url: url });
        return { url };
      }
      const prefix = `staged/${importId}-g${generation}/`;
      for (const [path, v] of Object.entries(files)) await env.STAGING.put(prefix + path, typeof v === "string" ? v : v.bytes || v.content);
      await env.STAGING.put(`${prefix}PR.md`, renderReport(report));
      return { url: null, staged: prefix };
    });
    if (pr.superseded) return { status: "superseded" };
    await step.do("to-awaiting-review", async () => {
      const moved = await db.transition(env.DB, importId, "qualifying", "awaiting-review");
      if (moved) await db.audit(env.DB, { actor: "factory", importId, event: "awaiting-review", detail: pr.url || `no PR token: recipe staged at ${pr.staged}` });
      return { moved };
    });
    // The workflow ends here. A verified merge webhook moves the import on
    // (api.mjs); the release itself is the catalog's publish workflow.
    return { status: "awaiting-review", prUrl: pr.url, ...(pr.staged ? { staged: pr.staged } : {}) };
  } catch (e) {
    await stop("failed", e?.code || "internal", e?.message || String(e));
    throw e;
  }
}
