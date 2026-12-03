// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// HTTP API of the import factory (spec §5). Plain fetch handler: no framework,
// no Cloudflare-specific imports, so it runs unchanged under the unit tests.
//
// Operator API (bearer token; v1.1 is operator-only):
//   POST /v1/imports                create or reuse an import            → 202
//   GET  /v1/imports/:id            state, attempts
//   GET  /v1/imports/:id/report     compatibility report (?format=md)
//   GET  /v1/imports/:id/logs       attempt logs (?attempt=<id> for one)
//   POST /v1/imports/:id/cancel
//   POST /v1/imports/:id/retry      only for retryable terminal states
//   GET  /v1/apps                   imports by status (candidate visibility)
//   POST /v1/triage                 per-engine feasibility for {source}: no import, no container
//   GET  /v1/gaps                   engine capabilities that ruled imports out, most frequent first
//
// Internal (attempt-scoped token minted per attempt; executors only):
//   GET|PUT /internal/attempts/:attemptId/objects/<key>
//   POST    /internal/attempts/:attemptId/result
//   POST    /internal/attempts/:attemptId/heartbeat
//
// GitHub:
//   POST /internal/github/webhook   verified by X-Hub-Signature-256
//
// env: DB (D1), STAGING (R2), IMPORT (Workflow binding), secrets (see auth.mjs),
//      DAILY_IMPORTS_PER_ACTOR, DAILY_IMPORTS_GLOBAL, PUBLIC_URL.

import { parseRef, formatRef, RefError } from "../../tools/import/core/ref.mjs";
import { getPolicy, policyTag } from "../../tools/import/core/policy.mjs";
import { hashCanonical, sha256Hex, isSha256 } from "../../tools/import/core/canonical.mjs";
import { TARGETS } from "../../tools/import/core/templates.mjs";
import { resolve as resolveSource } from "../../tools/import/core/resolve.mjs";
import { triage, orderEngines } from "../../tools/import/core/triage/index.mjs";
import { gatherEvidence } from "../../tools/import/core/triage/evidence.mjs";
import "../../tools/import/core/triage/extractors.mjs";
import { profilesFor, ENGINES_BY_ECOSYSTEM } from "../../tools/import/engines/profiles.mjs";
import * as db from "./db.mjs";
import { authenticateOperator, verifyAttemptToken, attemptBearer, verifyGithubSignature } from "./auth.mjs";

const MAX_BODY = 2 * 1024 * 1024;        // submission (tests + inline fixtures)
const MAX_OBJECT = 80 * 1024 * 1024;     // candidate artifact / log upload
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const err = (status, code, message) => json(status, { error: { code, message } });

async function readBody(request, max) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > max) return null;
  const buf = new Uint8Array(await request.arrayBuffer());
  return buf.length > max ? null : buf;
}

export const workflowInstanceId = (importId, generation) => `${importId}-g${generation}`;

const publicView = (row) => row && ({
  id: row.id, source: row.source, name: row.name, version: row.version, status: row.status, policy: row.policy_version,
  generation: row.generation, prUrl: row.pr_url, failure: row.failure_class ? { class: row.failure_class, detail: row.failure_detail } : null,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Validate and normalize a submission body into the options the workflow uses. */
export function normalizeSubmission(body) {
  if (!body || typeof body !== "object") throw new RefError("request body must be a JSON object");
  const ref = parseRef(body.source);
  const policy = getPolicy(body.policy);
  const str = (v, re, what) => { if (v === undefined) return undefined; if (typeof v !== "string" || !re.test(v)) throw new RefError(`invalid ${what}`); return v; };
  const targets = body.targets === undefined ? undefined : (() => {
    if (!Array.isArray(body.targets) || !body.targets.length || body.targets.some((t) => !TARGETS[t])) throw new RefError(`targets must be a non-empty subset of ${Object.keys(TARGETS).join(", ")}`);
    return [...new Set(body.targets)].sort();
  })();
  const tests = body.tests === undefined ? [] : body.tests;
  if (!Array.isArray(tests) || tests.length > policy.maxTests) throw new RefError("tests must be an array within the policy limit");
  // Inline fixtures: { "<relative path>": "<base64>" }. Stored content-addressed by the API.
  const fixtures = body.fixtures === undefined ? {} : body.fixtures;
  if (typeof fixtures !== "object" || Array.isArray(fixtures)) throw new RefError("fixtures must be an object of path → base64");
  for (const [k, v] of Object.entries(fixtures)) {
    if (typeof v !== "string" || k.startsWith("/") || k.split("/").some((s) => s === ".." || s === "")) throw new RefError(`invalid fixture path ${JSON.stringify(k)}`);
  }
  // Deliberately absent: raw shell commands, environment, secrets, network
  // destinations, toolchain or image selection. A submitter can only choose
  // among what the policy already allows.
  return {
    source: formatRef(ref),
    policy: policyTag(policy),
    policyId: policy.id,
    targets,
    bin: str(body.entrypoint ?? body.bin, /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, "entrypoint"),
    goPackage: str(body.goPackage, /^\.(\/[A-Za-z0-9._~-]+)*$/, "goPackage"),
    cargoPackage: str(body.cargoPackage, /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, "cargoPackage"),
    features: str(body.features, /^[A-Za-z0-9_,/-]{1,200}$/, "features"),
    noDefaultFeatures: body.noDefaultFeatures === true ? true : undefined,
    name: str(body.name, /^[a-z0-9][a-z0-9._-]{0,63}$/, "name"),
    // Engines to attempt even if the triage rules them out (an operator decision, recorded in the report).
    forceEngines: body.forceEngines === undefined ? undefined : (() => {
      const all = new Set(Object.values(ENGINES_BY_ECOSYSTEM).flat());
      if (!Array.isArray(body.forceEngines) || body.forceEngines.some((e) => !all.has(e))) throw new RefError(`forceEngines must be a subset of ${[...all].join(", ")}`);
      return [...new Set(body.forceEngines)].sort();
    })(),
    tests,
    fixtures,
  };
}

export async function handle(request, env, ctx = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const seg = path.split("/").filter(Boolean);
  try {
    if (path === "/healthz") return json(200, { ok: true });
    if (seg[0] === "internal" && seg[1] === "attempts" && seg[2]) return await internalAttempt(request, env, seg, url);
    if (path === "/internal/github/webhook" && request.method === "POST") return await githubWebhook(request, env);
    if (seg[0] === "v1") {
      const actor = await authenticateOperator(request, env);
      if (!actor) return err(401, "unauthorized", "a valid operator token is required");
      return await operatorApi(request, env, seg, url, actor, ctx);
    }
    return err(404, "not-found", "no such route");
  } catch (e) {
    if (e instanceof RefError || e?.code === "invalid-ref") return err(400, "invalid-request", e.message);
    if (/unknown policy/.test(e?.message || "")) return err(400, "invalid-request", e.message);
    console.error(JSON.stringify({ level: "error", route: path, message: String(e?.message || e) }));
    return err(500, "internal", "internal error");
  }
}

async function operatorApi(request, env, seg, url, actor, ctx = {}) {
  const m = request.method;
  // POST /v1/triage {source} — which engines could run it? Resolve + static
  // evidence + verdicts only: no import record, no quota, no container.
  if (seg[1] === "triage" && seg.length === 2 && m === "POST") {
    const raw = await readBody(request, 64 * 1024);
    if (!raw) return err(413, "too-large", "triage request too large");
    let body;
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return err(400, "invalid-request", "body is not JSON"); }
    if (!ctx.runtimeLock) return err(500, "internal", "runtime lock not configured");
    const ref = parseRef(body?.source);
    let resolved;
    try { resolved = await resolveSource(ref, { githubToken: env.GITHUB_TOKEN, fetchFn: ctx.fetchFn }); }
    catch (e) { if (e?.code && e.code !== "upstream-error") return err(422, e.code, e.message); throw e; }
    const evidence = await gatherEvidence(resolved, { githubToken: env.GITHUB_TOKEN, fetchFn: ctx.fetchFn });
    const learned = await db.learnedRulesFor(env.DB, resolved);
    const t = triage({ resolved, evidence, profiles: profilesFor(ctx.runtimeLock), learned });
    const { viable } = orderEngines(t);
    await db.audit(env.DB, { actor, event: "triage", detail: `${formatRef(ref)}: ${t.engines.map((e) => `${e.engine}=${e.verdict}`).join(" ")}` });
    return json(200, { source: formatRef(ref), app: resolved.name, version: resolved.version, ecosystem: resolved.ecosystem, engines: t.engines, order: viable.map((e) => e.engine), notes: t.notes, evidence: { packages: evidence.packages.length, complete: evidence.complete } });
  }
  // POST /v1/imports
  if (seg[1] === "imports" && seg.length === 2 && m === "POST") {
    const raw = await readBody(request, MAX_BODY);
    if (!raw) return err(413, "too-large", `submission exceeds ${MAX_BODY} bytes`);
    let body;
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return err(400, "invalid-request", "body is not JSON"); }
    const sub = normalizeSubmission(body);
    const { fixtures, ...options } = sub;
    // Fixture content is part of the request identity: hash it into the key.
    const fixtureHashes = {};
    const fixtureBytes = {};
    for (const [p, b64] of Object.entries(fixtures)) {
      let bytes;
      try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { return err(400, "invalid-request", `fixture ${p} is not base64`); }
      fixtureHashes[p] = await sha256Hex(bytes);
      fixtureBytes[p] = bytes;
    }
    options.fixtureHashes = fixtureHashes;
    const idem = request.headers.get("idempotency-key");
    const requestKey = await hashCanonical({ v: 1, options, ...(idem ? { idempotencyKey: idem.slice(0, 200) } : {}) });

    const existing = await db.getImportByKey(env.DB, requestKey);
    if (existing) return json(202, { ...publicView(existing), reused: true, statusUrl: `/v1/imports/${existing.id}` });

    const ok = await db.reserveQuota(env.DB, actor, { perActor: Number(env.DAILY_IMPORTS_PER_ACTOR || 20), global: Number(env.DAILY_IMPORTS_GLOBAL || 50) });
    if (!ok) return err(429, "budget-exhausted", "the daily import budget is used up; no new jobs are admitted until it resets");

    for (const [p, bytes] of Object.entries(fixtureBytes)) await env.STAGING.put(`fixtures/${fixtureHashes[p]}`, bytes);
    const { created, row } = await db.createOrGetImport(env.DB, { requestKey, source: options.source, actor, policyVersion: options.policy, options });
    if (created) {
      await db.audit(env.DB, { actor, importId: row.id, event: "submitted", detail: options.source });
      await startWorkflow(env, row);
    }
    return json(202, { ...publicView(row), reused: !created, statusUrl: `/v1/imports/${row.id}` });
  }

  // GET /v1/gaps — what nano lacks, ranked by how many imports it ruled out (ADR-0012).
  if (seg[1] === "gaps" && seg.length === 2 && m === "GET") {
    return json(200, { gaps: await db.listGaps(env.DB, url.searchParams.get("limit")) });
  }

  if (seg[1] === "apps" && seg.length === 2 && m === "GET") {
    return json(200, { imports: await db.searchImports(env.DB, { status: url.searchParams.get("status") || undefined, limit: url.searchParams.get("limit") }) });
  }

  if (seg[1] === "imports" && seg[2]) {
    if (!/^[0-9a-f]{16}$/.test(seg[2])) return err(400, "invalid-request", "bad import id");
    const row = await db.getImport(env.DB, seg[2]);
    if (!row) return err(404, "not-found", "no such import");
    const sub = seg[3];
    if (!sub && m === "GET") {
      const attempts = (await db.listAttempts(env.DB, row.id)).map((a) => ({
        id: a.id, kind: a.kind, target: a.target, strategy: a.strategy, status: a.status, buildKey: a.build_key,
        artifactSha256: a.artifact_sha256, failure: a.failure_class ? { class: a.failure_class, detail: a.failure_detail, retryable: !!a.retryable } : null, updatedAt: a.updated_at,
      }));
      return json(200, { ...publicView(row), attempts });
    }
    if (sub === "report" && m === "GET") {
      if (!row.report_key) return err(404, "not-ready", "no report yet");
      const md = url.searchParams.get("format") === "md";
      const obj = await env.STAGING.get(md ? row.report_key.replace(/\.json$/, ".md") : row.report_key);
      if (!obj) return err(404, "not-found", "report object missing");
      return new Response(obj.body, { headers: { "content-type": md ? "text/markdown; charset=utf-8" : "application/json", "cache-control": "no-store" } });
    }
    if (sub === "logs" && m === "GET") {
      const attempts = await db.listAttempts(env.DB, row.id);
      const want = url.searchParams.get("attempt");
      if (!want) return json(200, { logs: attempts.filter((a) => a.log_key).map((a) => ({ attempt: a.id, kind: a.kind, target: a.target, status: a.status })) });
      const a = attempts.find((x) => x.id === want);
      if (!a || !a.log_key) return err(404, "not-found", "no log for that attempt");
      const obj = await env.STAGING.get(a.log_key);
      if (!obj) return err(404, "not-found", "log object missing");
      // Build logs are untrusted upstream output: served as plain text, never as HTML.
      return new Response(obj.body, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });
    }
    if (sub === "cancel" && m === "POST") {
      const done = await db.cancelImport(env.DB, row.id);
      if (!done) return err(409, "not-cancelable", `import is ${row.status}`);
      await db.audit(env.DB, { actor, importId: row.id, event: "canceled" });
      try { await (await env.IMPORT.get(workflowInstanceId(row.id, row.generation))).terminate(); } catch { /* already finished */ }
      return json(202, publicView(await db.getImport(env.DB, row.id)));
    }
    if (sub === "retry" && m === "POST") {
      if (row.status === "failed" && row.failure_class && !["network", "executor", "rate-limited", "upstream-error"].includes(row.failure_class))
        return err(409, "not-retryable", `failure class ${row.failure_class} is deterministic; retrying would repeat it`);
      const done = await db.retryImport(env.DB, row.id);
      if (!done) return err(409, "not-retryable", `import is ${row.status}`);
      const fresh = await db.getImport(env.DB, row.id);
      await db.audit(env.DB, { actor, importId: row.id, event: "retried", detail: `generation ${fresh.generation}` });
      await startWorkflow(env, fresh);
      return json(202, publicView(fresh));
    }
  }
  return err(404, "not-found", "no such route");
}

async function startWorkflow(env, row) {
  const id = workflowInstanceId(row.id, row.generation);
  try { await env.IMPORT.create({ id, params: { importId: row.id, generation: row.generation } }); }
  catch (e) { if (!/already_exists/.test(String(e?.message || e))) throw e; } // duplicate start is harmless
}

// ---------------------------------------------------------------------------
// Executor-facing endpoints. The token names the attempt and its fencing
// token; both must match the URL and the attempt's current state.
// ---------------------------------------------------------------------------
async function internalAttempt(request, env, seg, url) {
  const attemptId = seg[2];
  const claim = await verifyAttemptToken(env, attemptBearer(request));
  if (!claim || claim.attemptId !== attemptId) return err(401, "unauthorized", "invalid attempt token");
  const attempt = await db.getAttempt(env.DB, attemptId);
  if (!attempt || attempt.fencing !== claim.fencing) return err(409, "stale", "attempt is not current");

  if (seg[3] === "result" && request.method === "POST") {
    const raw = await readBody(request, 1024 * 1024);
    if (!raw) return err(413, "too-large", "result too large");
    let result;
    try { result = JSON.parse(new TextDecoder().decode(raw)); } catch { return err(400, "invalid-request", "result is not JSON"); }
    if (result.attemptId !== attemptId || result.fencing !== claim.fencing) return err(409, "stale", "result does not match the token");
    const outcome = await db.recordAttemptResult(env.DB, result);
    if (outcome === "stale" || outcome === "unknown") return err(409, "stale", "attempt is not current");
    if (outcome === "accepted") {
      await env.STAGING.put(`attempts/${attemptId}/result.json`, JSON.stringify(result));
      const imp = await db.getImport(env.DB, attempt.import_id);
      try { await (await env.IMPORT.get(workflowInstanceId(imp.id, imp.generation))).sendEvent({ type: "attempt-result", payload: { attemptId } }); }
      catch { /* the workflow also reconciles from D1 on its wait timeout */ }
    }
    return json(200, { outcome });
  }

  if (seg[3] === "heartbeat" && request.method === "POST") {
    // The executor reports every 30 s while it works; a running attempt whose
    // heartbeat stops is failed within minutes instead of at lease expiry.
    const alive = await db.heartbeat(env.DB, attemptId, claim.fencing);
    return alive ? json(200, { ok: true }) : err(409, "stale", "attempt is not running");
  }

  if (seg[3] === "objects") {
    const key = seg.slice(4).map(decodeURIComponent).join("/");
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key) || key.includes("..")) return err(400, "invalid-request", "bad key");
    const own = key.startsWith(`attempts/${attemptId}/`);
    const cas = /^(candidates|fixtures)\/([0-9a-f]{64})$/.exec(key);
    if (request.method === "GET" || request.method === "HEAD") {
      // Readable: fixtures (all kinds) and candidates (qualify attempts only).
      const allowed = cas && (cas[1] === "fixtures" || attempt.kind === "qualify");
      if (!allowed) return err(403, "forbidden", "this attempt may not read that object");
      const obj = await env.STAGING.get(key);
      if (!obj) return err(404, "not-found", "no such object");
      return new Response(request.method === "HEAD" ? null : obj.body, { headers: { "content-type": "application/octet-stream" } });
    }
    if (request.method === "PUT") {
      // Writable: the attempt's own prefix, and candidates/<sha256> for build attempts.
      const casWrite = cas && cas[1] === "candidates" && attempt.kind === "build";
      if (!own && !casWrite) return err(403, "forbidden", "this attempt may not write that object");
      const bytes = await readBody(request, MAX_OBJECT);
      if (!bytes) return err(413, "too-large", `object exceeds ${MAX_OBJECT} bytes`);
      if (casWrite) {
        const got = await sha256Hex(bytes);
        if (!isSha256(got) || got !== cas[2]) return err(422, "hash-mismatch", "content does not hash to its key");
      }
      await env.STAGING.put(key, bytes);
      return json(200, { key });
    }
  }
  return err(404, "not-found", "no such route");
}

// ---------------------------------------------------------------------------
// GitHub webhook: a merged recipe PR moves the import to release-queued. The
// release itself is the catalog's existing publish workflow (ADR-0008, 0009);
// nothing here builds, signs or publishes.
// ---------------------------------------------------------------------------
async function githubWebhook(request, env) {
  const raw = await readBody(request, 1024 * 1024);
  if (!raw) return err(413, "too-large", "payload too large");
  const text = new TextDecoder().decode(raw);
  if (!(await verifyGithubSignature(env, text, request.headers.get("x-hub-signature-256")))) return err(401, "unauthorized", "bad signature");
  if (request.headers.get("x-github-event") !== "pull_request") return json(202, { ignored: true });
  let ev;
  try { ev = JSON.parse(text); } catch { return err(400, "invalid-request", "payload is not JSON"); }
  const pr = ev.pull_request;
  const m = /^factory\/([0-9a-f]{16})$/.exec(pr?.head?.ref || "");
  if (!m || ev.repository?.full_name !== env.CATALOG_REPO) return json(202, { ignored: true });
  if (ev.action !== "closed") return json(202, { ignored: true });
  const row = await db.getImport(env.DB, m[1]);
  if (!row) return json(202, { ignored: true });
  if (pr.merged === true && pr.base?.ref === (env.CATALOG_BASE_BRANCH || "main")) {
    const moved = await db.transition(env.DB, row.id, "awaiting-review", "release-queued");
    if (moved) await db.audit(env.DB, { actor: `github:${pr.merged_by?.login || "unknown"}`, importId: row.id, event: "merged", detail: pr.merge_commit_sha });
    return json(200, { moved });
  }
  // Closed without merge: the reviewer rejected the candidate.
  const canceled = await db.cancelImport(env.DB, row.id);
  if (canceled) await db.audit(env.DB, { actor: `github:${ev.sender?.login || "unknown"}`, importId: row.id, event: "review-rejected" });
  return json(200, { canceled });
}
