// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Pipeline tests with an in-process step driver and simulated executors that
// talk to the real API handler (token-scoped object store + result callback).
// The real containers are exercised by test/e2e-local.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handle } from "../src/api.mjs";
import { runImportPipeline } from "../src/pipeline.mjs";
import * as db from "../src/db.mjs";
import { makeEnv, req, sha256 } from "./helpers.mjs";

const runtimeLock = JSON.parse(readFileSync(new URL("../../tools/nano-runtime.lock.json", import.meta.url), "utf8"));
const toolchain = { id: "builder-1", digest: "1".repeat(64) };

// crates.io answers for a small binary crate.
const CRATES = {
  "https://crates.io/api/v1/crates/demo": { crate: { max_stable_version: "1.2.3", repository: "https://github.com/x/demo" } },
  "https://crates.io/api/v1/crates/demo/1.2.3": { version: { crate: "demo", num: "1.2.3", checksum: "c".repeat(64), license: "MIT", bin_names: ["demo"], yanked: false } },
  "https://crates.io/api/v1/crates/libonly": { crate: { max_stable_version: "1.0.0" } },
  "https://crates.io/api/v1/crates/libonly/1.0.0": { version: { crate: "libonly", num: "1.0.0", checksum: "d".repeat(64), license: "MIT", bin_names: [] } },
};
const fetchFn = async (url) => (CRATES[url] ? new Response(JSON.stringify(CRATES[url]), { status: 200 }) : new Response("{}", { status: 404 }));

// Step driver: runs steps inline; an event wait "times out" at once so the
// pipeline falls back to polling durable state, as it does in production.
const step = () => {
  const log = [];
  return { log, do: async (name, fn) => { log.push(name); return fn(); }, sleep: async () => {}, waitForEvent: async () => { throw new Error("timeout"); } };
};

const ARTIFACT = new TextEncoder().encode("candidate-bytes");
const OUT = { exitCode: 0, stdoutBytes: 5, stdoutSha256: "a".repeat(64) };

// A simulated executor: does what the container would, through the same HTTP
// endpoints and with the same attempt token.
function executors(env, { started, behave = {} }) {
  return async (role, request, callback) => {
    started.push({ role, kind: request.kind, id: request.attemptId });
    const mode = behave[request.kind] || "ok";
    if (mode === "silent") return; // container evicted / callback lost
    const path = new URL(callback.url).pathname;
    const post = (result) => handle(req("POST", `${path}/result`, { token: callback.token, body: { schema: 1, attemptId: request.attemptId, fencing: request.fencing, kind: request.kind, ...result } }), env);
    if (mode === "fail") return void (await post({ status: "failed", failure: { class: "compile-error", retryable: false, detail: "error[E0308]: mismatched types" } }));
    if (request.kind === "reference") return void (await post({ status: "built", reference: request.tests.map((t) => ({ id: t.id, ...OUT })), referenceBinarySha256: "e".repeat(64), toolchain }));
    if (request.kind === "build") {
      const key = `candidates/${sha256(ARTIFACT)}`;
      const put = await handle(req("PUT", `${path}/objects/${key}`, { token: callback.token, body: ARTIFACT }), env);
      assert.equal(put.status, 200);
      return void (await post({ status: "built", artifactSha256: sha256(ARTIFACT), artifactKey: key, artifactSize: ARTIFACT.length, toolchain }));
    }
    // qualify: reads the candidate by hash, as the real qualifier does
    const got = await handle(req("GET", `${path}/objects/candidates/${request.artifactSha256}`, { token: callback.token }), env);
    assert.equal(got.status, 200);
    const pass = { status: "pass", detail: "ok" };
    const status = mode === "reject" ? "incompatible" : "qualified";
    await post({ status: "built", qualification: {
      status, reason: status === "qualified" ? "" : "G3: differs from upstream",
      gates: { G0: pass, G1: pass, G2: pass, G3: status === "qualified" ? pass : { status: "fail", detail: "differs" }, G4: pass, G5: pass, G6: pass, G7: { status: "skip", detail: "" } },
      tests: request.tests.map((t) => ({ id: t.id, argv: t.argv, smoke: !!t.smoke, reference: OUT, nano: OUT, match: true })),
      syscalls: [], imports: [], metrics: { bytes: ARTIFACT.length, compressedBytes: 10 },
      runtime: { version: "0.3.0", digest: "9".repeat(64) },
      lock: { schema: 1, name: request.name, buildKey: "b".repeat(64), build: { source: request.attempt.source }, artifact: { sha256: request.artifactSha256 }, qualification: { qualificationKey: sha256(request.attemptId) } },
    } });
  };
}

async function submit(env, body) {
  const res = await handle(req("POST", "/v1/imports", { token: env._operatorToken, body }), env);
  assert.equal(res.status, 202);
  return (await res.json()).id;
}
const TESTS = { tests: [{ id: "run", argv: ["demo", "/in/a.txt"], fixtures: [{ from: "fixtures/a.txt", to: "/in/a.txt" }] }], fixtures: { "fixtures/a.txt": Buffer.from("hello\n").toString("base64") } };

function deps(env, extra = {}) {
  const started = [], prs = [];
  return {
    started, prs,
    runtimeLock, toolchain, fetchFn,
    startAttempt: executors(env, { started, behave: extra.behave }),
    proposePr: async (pr) => { prs.push(pr); return `https://github.com/userland-run/catalog/pull/${prs.length}`; },
    ...(extra.leaseSeconds !== undefined ? { leaseSeconds: extra.leaseSeconds } : {}),
  };
}

test("happy path: reference, two builds, independent qualification, report, one PR, awaiting review", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env);
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "awaiting-review");
  const row = await db.getImport(env.DB, id);
  assert.equal(row.status, "awaiting-review");
  assert.equal(row.name, "demo");
  assert.equal(row.version, "1.2.3");
  assert.equal(row.pr_url, "https://github.com/userland-run/catalog/pull/1");
  // reference + 2 builds on the builder, 2 qualifications on the qualifier — never mixed
  assert.deepEqual(d.started.map((s) => `${s.role}:${s.kind}`), ["builder:reference", "builder:build", "builder:build", "qualifier:qualify", "qualifier:qualify"]);
  // the PR carries the recipe in the current catalog layout, golden filled in from the reference
  const files = d.prs[0].files;
  assert.deepEqual(Object.keys(files).sort(), ["recipes/demo/build.lock.json", "recipes/demo/build.sh", "recipes/demo/recipe.toml", "recipes/demo/test/factory-tests.json", "recipes/demo/test/fixtures/a.txt", "recipes/demo/test/run.json"]);
  const run = JSON.parse(files["recipes/demo/test/run.json"]);
  assert.equal(run.expect.stdoutSha256, OUT.stdoutSha256);
  assert.deepEqual(run.load, [{ from: "fixtures/a.txt", to: "/in/a.txt" }]);
  assert.match(files["recipes/demo/recipe.toml"], /^kind = "wasm-app"$/m);               // first qualifying target in policy order
  assert.match(files["recipes/demo/build.sh"].content, /fetch_sha256 "\$URL" \.src\.crate "\$SHA256"/);
  assert.equal(new TextDecoder().decode(files["recipes/demo/test/fixtures/a.txt"].bytes), "hello\n");
  assert.match(d.prs[0].body, /# Import report: demo 1\.2\.3/);
  // report + qualification evidence are durable
  const report = JSON.parse(new TextDecoder().decode(env.STAGING.objects.get(`reports/${id}.json`)));
  assert.equal(report.status, "awaiting-review");
  assert.equal(report.attempts.filter((a) => a.status === "qualified").length, 2);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM qualifications").first()).n, 2);
  assert.ok((await env.DB.prepare("SELECT event FROM audit_events WHERE import_id = ? AND event = 'awaiting-review'").bind(id).first()));
});

test("replaying the whole workflow starts no second attempt and opens no second PR", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env);
  await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  const before = d.started.length;
  const again = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(d.started.length, before);
  assert.equal(d.prs.length, 1);
  assert.equal(again.prUrl, "https://github.com/userland-run/catalog/pull/1");
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM attempts WHERE import_id = ?").bind(id).first()).n, 5);
});

test("a lost callback / evicted container ends as a retryable failure, never as success", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env, { behave: { reference: "silent", build: "silent" }, leaseSeconds: -1 });
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "failed");
  const row = await db.getImport(env.DB, id);
  assert.equal(row.status, "failed");
  assert.equal(row.failure_class, "executor");
  assert.equal(d.prs.length, 0);
  assert.equal(d.started.filter((s) => s.kind === "qualify").length, 0);                 // nothing unbuilt is ever qualified
  const attempts = await db.listAttempts(env.DB, id);
  assert.ok(attempts.every((a) => a.status === "failed" && a.retryable === 1));
  // and it is retryable through the API
  assert.equal((await handle(req("POST", `/v1/imports/${id}/retry`, { token: env._operatorToken }), env)).status, 202);
});

test("a compile error is incompatible/failed for good: no qualification, no PR, not retryable", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env, { behave: { build: "fail" } });
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "incompatible");
  assert.equal(d.prs.length, 0);
  assert.equal(d.started.filter((s) => s.kind === "qualify").length, 0);
  assert.equal((await handle(req("POST", `/v1/imports/${id}/retry`, { token: env._operatorToken }), env)).status, 409);
});

test("a candidate the qualifier rejects is never proposed, whatever the builder said", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env, { behave: { qualify: "reject" } });
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "incompatible");
  assert.equal(d.prs.length, 0);
  assert.equal((await db.getImport(env.DB, id)).pr_url, null);
});

test("a request that cannot be built is incompatible without starting any container", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:libonly" });
  const d = deps(env);
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "incompatible");
  assert.equal(d.started.length, 0);
  assert.equal((await db.getImport(env.DB, id)).failure_class, "no-binary");
});

test("a test that names a fixture which was not uploaded is rejected at planning", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", tests: TESTS.tests });
  const d = deps(env);
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "incompatible");
  assert.equal(d.started.length, 0);
  assert.equal((await db.getImport(env.DB, id)).failure_class, "invalid-test");
});

test("a superseded workflow instance (older generation) does nothing", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  await env.DB.prepare("UPDATE imports SET generation = 2 WHERE id = ?").bind(id).run();
  const d = deps(env);
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "superseded");
  assert.equal(d.started.length, 0);
  assert.equal((await db.getImport(env.DB, id)).status, "submitted");
});

test("global build concurrency is respected before an attempt starts", async () => {
  const env = makeEnv({ BUILD_CONCURRENCY: "1" });
  const other = await submit(env, { source: "cargo:demo", targets: ["wasm32-wasip1"] });
  await db.scheduleAttempt(env.DB, { id: `${other}-b0-g1`, importId: other, kind: "build", fencing: 1 }, 600);   // someone else's running build
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env);
  const s = step();
  let sleeps = 0;
  s.sleep = async () => { if (++sleeps === 2) await env.DB.prepare("UPDATE attempts SET status = 'built' WHERE id = ?").bind(`${other}-b0-g1`).run(); };
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, s, d);
  assert.equal(out.status, "awaiting-review");
  assert.equal(sleeps, 2);                                                                // waited until capacity was free
});
