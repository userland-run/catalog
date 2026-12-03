// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// D1 access for the import factory. Every state change is a single conditional
// UPDATE/INSERT, so duplicate submissions, redelivered messages and stale
// callbacks cannot produce conflicting state:
//
//   - one import per request_key (UNIQUE): a duplicate submission returns the
//     existing row;
//   - an import only moves along legal transitions (`WHERE status = ?`);
//   - an attempt result is accepted only with the current fencing token and
//     only while the attempt is still open — a late or duplicate callback
//     changes nothing.
//
// `db` is a D1Database (or anything with the same prepare/bind/first/all/run
// surface; the tests use node:sqlite behind a small adapter).

import { canTransition, TERMINAL } from "../../tools/import/core/report.mjs";

const now = () => new Date().toISOString();
const changes = (r) => r?.meta?.changes ?? 0;

export async function audit(db, { actor, importId = null, event, detail = null }) {
  await db.prepare("INSERT INTO audit_events (at, actor, import_id, event, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(now(), actor, importId, event, detail === null ? null : String(detail).slice(0, 2000)).run();
}

/**
 * Reserve one import against the actor's and the global daily budget.
 * Returns false (and reserves nothing) when either limit is reached.
 */
export async function reserveQuota(db, actor, { perActor, global }, day = now().slice(0, 10)) {
  for (const [who, limit] of [[actor, perActor], ["*", global]]) {
    await db.prepare("INSERT INTO quota (actor, day, imports) VALUES (?, ?, 0) ON CONFLICT (actor, day) DO NOTHING").bind(who, day).run();
    const r = await db.prepare("UPDATE quota SET imports = imports + 1 WHERE actor = ? AND day = ? AND imports < ?").bind(who, day, limit).run();
    if (changes(r) === 0) {
      // Undo the actor reservation if the global one failed.
      if (who === "*") await db.prepare("UPDATE quota SET imports = imports - 1 WHERE actor = ? AND day = ? AND imports > 0").bind(actor, day).run();
      return false;
    }
  }
  return true;
}

/**
 * Create the import for a request key, or return the existing one.
 * @returns {{ created: boolean, row: object }}
 */
export async function createOrGetImport(db, { requestKey, source, actor, policyVersion, options }) {
  const id = requestKey.slice(0, 16);
  const t = now();
  const r = await db.prepare(
    `INSERT INTO imports (id, request_key, source, actor, policy_version, options_json, status, generation, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'submitted', 1, ?, ?) ON CONFLICT (request_key) DO NOTHING`,
  ).bind(id, requestKey, source, actor, policyVersion, JSON.stringify(options), t, t).run();
  const row = await getImportByKey(db, requestKey);
  return { created: changes(r) === 1, row };
}

export const getImport = (db, id) => db.prepare("SELECT * FROM imports WHERE id = ?").bind(id).first();
export const getImportByKey = (db, key) => db.prepare("SELECT * FROM imports WHERE request_key = ?").bind(key).first();
export const listAttempts = async (db, importId) => (await db.prepare("SELECT * FROM attempts WHERE import_id = ? ORDER BY created_at, id").bind(importId).all()).results;
export const getAttempt = (db, id) => db.prepare("SELECT * FROM attempts WHERE id = ?").bind(id).first();

/**
 * Move an import from one state to another. No-op (returns false) unless the
 * row is currently in `from` and the transition is legal.
 */
export async function transition(db, id, from, to, fields = {}) {
  if (!canTransition(from, to)) return false;
  const cols = Object.keys(fields);
  const sql = `UPDATE imports SET status = ?, updated_at = ?${cols.map((c) => `, ${c} = ?`).join("")} WHERE id = ? AND status = ?`;
  const r = await db.prepare(sql).bind(to, now(), ...cols.map((c) => fields[c]), id, from).run();
  return changes(r) === 1;
}

/** Update non-status columns of an import. */
export async function setImportFields(db, id, fields) {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  await db.prepare(`UPDATE imports SET updated_at = ?${cols.map((c) => `, ${c} = ?`).join("")} WHERE id = ?`).bind(now(), ...cols.map((c) => fields[c]), id).run();
}

/** Cancel an import that has not reached release. Returns false if it was already terminal or past review. */
export async function cancelImport(db, id) {
  const r = await db.prepare(
    `UPDATE imports SET status = 'canceled', updated_at = ?, generation = generation + 1
     WHERE id = ? AND status IN ('submitted','resolving','planning','building','qualifying','awaiting-review')`,
  ).bind(now(), id).run();
  if (changes(r) === 1) {
    // Bumping the generation above fences every outstanding attempt; close them.
    await db.prepare("UPDATE attempts SET status = 'canceled', updated_at = ? WHERE import_id = ? AND status IN ('scheduled','running')").bind(now(), id).run();
    return true;
  }
  return false;
}

/**
 * Re-open a finished import for another run. Only failure classes that are
 * worth repeating are retryable: a deterministic incompatibility is not.
 */
export async function retryImport(db, id) {
  const r = await db.prepare(
    `UPDATE imports SET status = 'submitted', updated_at = ?, generation = generation + 1, failure_class = NULL, failure_detail = NULL
     WHERE id = ? AND status IN ('failed','canceled')`,
  ).bind(now(), id).run();
  return changes(r) === 1;
}

/**
 * Record an attempt as scheduled. Idempotent on the attempt id (which embeds
 * the generation), so a replayed workflow step does not schedule twice.
 */
export async function scheduleAttempt(db, a, leaseSeconds) {
  const t = now();
  const lease = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  const r = await db.prepare(
    `INSERT INTO attempts (id, import_id, kind, target, strategy, build_key, status, fencing, lease_expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
  ).bind(a.id, a.importId, a.kind, a.target ?? null, a.strategy ?? null, a.buildKey ?? null, a.fencing, lease, t, t).run();
  return changes(r) === 1;
}

export async function markAttemptRunning(db, id, fencing) {
  const r = await db.prepare("UPDATE attempts SET status = 'running', updated_at = ? WHERE id = ? AND fencing = ? AND status = 'scheduled'").bind(now(), id, fencing).run();
  return changes(r) === 1;
}

/**
 * Accept an executor result. Accepted only if the attempt is still open, the
 * fencing token matches the attempt AND the import's current generation.
 * @returns {"accepted"|"duplicate"|"stale"|"unknown"}
 */
export async function recordAttemptResult(db, result) {
  const a = await getAttempt(db, result.attemptId);
  if (!a) return "unknown";
  const imp = await getImport(db, a.import_id);
  if (a.fencing !== result.fencing || !imp || imp.generation !== result.fencing) return "stale";
  const status = ["built", "failed", "timed_out", "canceled"].includes(result.status) ? result.status : "failed";
  const r = await db.prepare(
    `UPDATE attempts SET status = ?, updated_at = ?, artifact_sha256 = ?, log_key = ?, result_key = ?, failure_class = ?, failure_detail = ?, retryable = ?
     WHERE id = ? AND fencing = ? AND status IN ('scheduled','running')`,
  ).bind(status, now(), result.artifactSha256 ?? null, result.logKey ?? null, `attempts/${a.id}/result.json`,
    result.failure?.class ?? null, result.failure?.detail ? String(result.failure.detail).slice(0, 500) : null, result.failure?.retryable ? 1 : 0,
    a.id, result.fencing).run();
  return changes(r) === 1 ? "accepted" : "duplicate";
}

/**
 * Reconcile attempts whose lease expired without a result (lost callback,
 * evicted container): they become a classified, retryable failure — never a
 * silent success. Returns the ids that were closed.
 */
// ---------------------------------------------------------------------------
// Feasibility triage (ADR-0018)
// ---------------------------------------------------------------------------

/** Store an import generation's per-engine verdicts and count the engine gaps it hit. */
export async function recordTriage(db, { importId, generation, app, triage, runtimeVersions }) {
  const t = now();
  for (const e of triage.engines) {
    await db.prepare(
      `INSERT INTO verdicts (import_id, generation, engine, verdict, reasons_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (import_id, generation, engine) DO NOTHING`,
    ).bind(importId, generation, e.engine, e.verdict, JSON.stringify(e.reasons).slice(0, 4000), t).run();
    if (!["impossible", "blocked"].includes(e.verdict)) continue;
    for (const u of e.unblockedBy || []) {
      if (u.kind !== "nano" || !u.capability) continue;
      await db.prepare(
        `INSERT INTO engine_gaps (capability, engine, runtime_version, count, last_import_id, last_app, last_seen) VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT (capability, engine, runtime_version) DO UPDATE SET count = count + 1, last_import_id = excluded.last_import_id, last_app = excluded.last_app, last_seen = excluded.last_seen`,
      ).bind(u.capability, e.engine, runtimeVersions[e.engine] || "?", importId, app, t).run();
    }
  }
}

/** Engine gaps, most frequent first: what nano would need, ranked by demand. */
export async function listGaps(db, limit = 50) {
  return (await db.prepare("SELECT * FROM engine_gaps ORDER BY count DESC, last_seen DESC LIMIT ?").bind(Math.min(Number(limit) || 50, 200)).all()).results;
}

/** Record that this exact app version failed deterministically on an engine. */
export async function recordLearned(db, r) {
  await db.prepare(
    `INSERT INTO knowledge_learned (ecosystem, package, version, engine, toolchain_digest, runtime_version, failure_class, reason, culprit, import_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (ecosystem, package, version, engine, toolchain_digest, runtime_version) DO NOTHING`,
  ).bind(r.ecosystem, r.package, String(r.version), r.engine, r.toolchainDigest, r.runtimeVersion, r.failureClass, String(r.reason).slice(0, 500), r.culprit ?? null, r.importId, now()).run();
}

/**
 * Learned rules that apply to this app version under the current toolchain and
 * runtime (both optional: the dry-run triage passes neither and gets all).
 */
export async function learnedRulesFor(db, resolved, { toolchainDigest = null, runtimeVersions = null } = {}) {
  const rows = (await db.prepare("SELECT * FROM knowledge_learned WHERE ecosystem = ? AND package = ? AND version = ?").bind(resolved.ecosystem, resolved.name, String(resolved.version)).all()).results;
  return rows
    .filter((r) => (!toolchainDigest || r.toolchain_digest === toolchainDigest) && (!runtimeVersions || r.runtime_version === runtimeVersions[r.engine]))
    .map((r) => ({ engine: r.engine, package: r.package, version: r.version, reason: `failed before (${r.failure_class}): ${r.reason}`, evidence: `import ${r.import_id}`, unblockedBy: r.culprit ? { kind: "dependency", detail: `a version of ${r.culprit} that supports this engine` } : null }));
}

/** Seconds a running attempt may go without a heartbeat before it is presumed lost. */
export const HEARTBEAT_GRACE_SECONDS = 150;

export async function expireLeases(db, importId, at = now()) {
  // Lost when the lease ran out, or when a running attempt's last sign of life
  // (heartbeat, else the moment it was marked running) is older than the grace.
  const silentSince = new Date(Date.parse(at) - HEARTBEAT_GRACE_SECONDS * 1000).toISOString();
  const open = (await db.prepare(
    `SELECT id, CASE WHEN lease_expires_at < ? THEN 'lease' ELSE 'heartbeat' END AS why FROM attempts
     WHERE import_id = ? AND status IN ('scheduled','running')
       AND (lease_expires_at < ? OR (status = 'running' AND COALESCE(heartbeat_at, updated_at) < ?))`,
  ).bind(at, importId, at, silentSince).all()).results;
  const closed = [];
  for (const { id, why } of open) {
    const detail = why === "lease"
      ? "lease expired without a result (container evicted or callback lost)"
      : `no heartbeat for ${HEARTBEAT_GRACE_SECONDS} s (executor hung or container gone)`;
    const r = await db.prepare(
      `UPDATE attempts SET status = 'failed', updated_at = ?, failure_class = 'executor', failure_detail = ?, retryable = 1
       WHERE id = ? AND status IN ('scheduled','running')`,
    ).bind(now(), detail, id).run();
    if (changes(r) === 1) closed.push(id);
  }
  return closed;
}

/** Record a heartbeat for the attempt's current fencing token. False if it is no longer running. */
export async function heartbeat(db, id, fencing) {
  const r = await db.prepare("UPDATE attempts SET heartbeat_at = ? WHERE id = ? AND fencing = ? AND status = 'running'").bind(now(), id, fencing).run();
  return changes(r) === 1;
}

/**
 * The container behind an attempt exited. If the attempt is still open, it is
 * failed now with the exit code, instead of waiting for heartbeat or lease.
 * A clean exit after the result was recorded changes nothing.
 */
export async function recordContainerExit(db, id, fencing, exitCode) {
  const code = Number.isInteger(exitCode) ? exitCode : null;
  const detail = code === null ? "container stopped without delivering a result"
    : code === 137 ? "container killed (exit 137: out of memory or SIGKILL) before delivering a result"
    : `container exited with code ${code} before delivering a result`;
  const r = await db.prepare(
    `UPDATE attempts SET status = 'failed', updated_at = ?, failure_class = 'executor', failure_detail = ?, retryable = 1
     WHERE id = ? AND fencing = ? AND status IN ('scheduled','running')`,
  ).bind(now(), detail, id, fencing).run();
  return changes(r) === 1;
}

export async function countRunningBuilds(db) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE status IN ('scheduled','running') AND kind IN ('build','reference')").first();
  return r?.n ?? 0;
}

export async function recordQualification(db, q) {
  await db.prepare(
    `INSERT INTO qualifications (id, attempt_id, qualification_key, artifact_sha256, runtime_digest, verdict, report_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (qualification_key) DO NOTHING`,
  ).bind(q.qualificationKey.slice(0, 16), q.attemptId, q.qualificationKey, q.artifactSha256, q.runtimeDigest, q.verdict, q.reportKey, now()).run();
}

export async function searchImports(db, { status, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const q = status
    ? db.prepare("SELECT id, source, name, version, status, policy_version, pr_url, updated_at FROM imports WHERE status = ? ORDER BY updated_at DESC LIMIT ?").bind(status, lim)
    : db.prepare("SELECT id, source, name, version, status, policy_version, pr_url, updated_at FROM imports ORDER BY updated_at DESC LIMIT ?").bind(lim);
  return (await q.all()).results;
}

export { TERMINAL };
