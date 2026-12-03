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
  // sd 1.0.0: the knowledge base records it failing on both engines.
  "https://crates.io/api/v1/crates/sd": { crate: { max_stable_version: "1.0.0" } },
  "https://crates.io/api/v1/crates/sd/1.0.0": { version: { crate: "sd", num: "1.0.0", checksum: "5".repeat(64), license: "MIT", bin_names: ["sd"] } },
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
    // Only the wasm build fails, in a dependency the log names (attribution).
    if (mode === "fail-wasm" && /wasm32-wasip1/.test(request.files?.["recipe.toml"] || ""))
      return void (await post({ status: "failed", failure: { class: "unsupported-target", retryable: false, detail: "undefined: unix.IoctlGetTermios", culprit: { ecosystem: "rust", package: "termios", version: "0.3.3" } } }));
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
    ...(extra.noPrToken ? { canProposePr: () => false } : {}),
  };
}

// ---- feasibility triage (ADR-0018) ------------------------------------------------

test("triage rules out every engine: incompatible with zero containers, and the gap is counted", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:sd@1.0.0", tests: [{ id: "run", argv: ["sd", "a", "b"] }] });
  const d = deps(env);
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "incompatible");
  assert.equal(d.started.length, 0, "no container may start");
  const row = await db.getImport(env.DB, id);
  assert.equal(row.failure_class, "no-viable-engine");
  const report = JSON.parse(new TextDecoder().decode(env.STAGING.objects.get(`reports/${id}.json`)));
  assert.deepEqual(report.triage.map((e) => `${e.engine}:${e.verdict}`), ["wasm:blocked", "riscv:blocked"]);
  const verdicts = (await env.DB.prepare("SELECT engine, verdict FROM verdicts WHERE import_id = ? ORDER BY engine").bind(id).all()).results;
  assert.deepEqual(verdicts.map((v) => `${v.engine}:${v.verdict}`), ["riscv:blocked", "wasm:blocked"]);
  const gaps = await (await handle(req("GET", "/v1/gaps", { token: env._operatorToken }), env)).json();
  assert.ok(gaps.gaps.some((g) => g.engine === "riscv" && g.capability === "syscall" && g.count === 1 && g.last_app === "sd 1.0.0"));
});

test("a deterministic failure is learned: an identical rebuild skips that engine, and the culprit becomes a proposed rule", async () => {
  const env = makeEnv();
  const id1 = await submit(env, { source: "cargo:demo", ...TESTS });
  const d1 = deps(env, { behave: { build: "fail-wasm" } });
  const out1 = await runImportPipeline(env, { importId: id1, generation: 1 }, step(), d1);
  assert.equal(out1.status, "awaiting-review"); // wasm failed, RISC-V qualified
  const r1 = JSON.parse(new TextDecoder().decode(env.STAGING.objects.get(`reports/${id1}.json`)));
  assert.deepEqual(r1.proposedRules.map((r) => `${r.package}@${r.versions[0]}:${r.engine}`), ["termios@0.3.3:wasm"]);
  // Same app version, different request (another test): wasm is not rebuilt.
  const id2 = await submit(env, { source: "cargo:demo", tests: [{ id: "other", argv: ["demo", "--help"] }] });
  const d2 = deps(env);
  await runImportPipeline(env, { importId: id2, generation: 1 }, step(), d2);
  assert.deepEqual(d2.started.map((s) => s.kind), ["reference", "build", "qualify"]);
  const r2 = JSON.parse(new TextDecoder().decode(env.STAGING.objects.get(`reports/${id2}.json`)));
  assert.equal(r2.triage.find((e) => e.engine === "wasm").verdict, "blocked");
  assert.match(r2.triage.find((e) => e.engine === "wasm").reasons[0].detail, /failed before \(unsupported-target\)/);
  assert.deepEqual(r2.attempts.map((a) => a.target), ["riscv64gc-linux-musl"]);
});

test("without a PR token the qualified recipe is staged and the import still awaits review", async () => {
  const env = makeEnv();
  const id = await submit(env, { source: "cargo:demo", ...TESTS });
  const d = deps(env, { noPrToken: true });
  const out = await runImportPipeline(env, { importId: id, generation: 1 }, step(), d);
  assert.equal(out.status, "awaiting-review");
  assert.equal(d.prs.length, 0);
  assert.ok(env.STAGING.objects.has(`${out.staged}recipes/demo/recipe.toml`) && env.STAGING.objects.has(`${out.staged}PR.md`));
  assert.equal((await db.getImport(env.DB, id)).status, "awaiting-review");
});

test("POST /v1/triage answers per engine without creating an import or starting anything", async () => {
  const env = makeEnv();
  const res = await handle(req("POST", "/v1/triage", { token: env._operatorToken, body: { source: "cargo:sd@1.0.0" } }), env, { runtimeLock, fetchFn });
  assert.equal(res.status, 200);
  const t = await res.json();
  assert.deepEqual(t.engines.map((e) => `${e.engine}:${e.verdict}`), ["wasm:blocked", "riscv:blocked"]);
  assert.deepEqual(t.order, []);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM imports").first()).n, 0);
  assert.equal((await handle(req("POST", "/v1/triage", { body: { source: "cargo:sd@1.0.0" } }), env, { runtimeLock, fetchFn })).status, 401);
});

test("happy path: triage, reference, first engine built and independently qualified, the second never built, one PR", async () => {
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
  // reference + the first engine's build on the builder, its qualification on the
  // qualifier — never mixed. wasm qualified, so the RISC-V build never starts.
  assert.deepEqual(d.started.map((s) => `${s.role}:${s.kind}`), ["builder:reference", "builder:build", "qualifier:qualify"]);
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
  assert.equal(report.attempts.filter((a) => a.status === "qualified").length, 1);
  assert.deepEqual(report.attempts.map((a) => `${a.target}:${a.status}`), ["wasm32-wasip1:qualified", "riscv64gc-linux-musl:skipped"]);
  assert.equal(report.triage.find((e) => e.engine === "wasm").verdict, "plausible");
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM qualifications").first()).n, 1);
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
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM attempts WHERE import_id = ?").bind(id).first()).n, 3);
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
