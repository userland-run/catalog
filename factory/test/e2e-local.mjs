#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Local end-to-end run of the control plane — everything except Cloudflare:
//
//   real API handler (api.mjs) behind a local HTTP server
//   real pipeline (pipeline.mjs) with an in-process step driver
//   real D1 schema (node:sqlite) and an in-memory R2
//   real builder and qualifier images, started in their HTTP `serve` mode,
//   fetching fixtures / uploading candidates / posting results through the
//   attempt-token-scoped endpoints, exactly as under Cloudflare Containers
//   live source resolution (crates.io / GitHub / Go proxy)
//
// The pull request is not opened: the files it would contain are written to
// --out and checked with tools/import/check-lock.mjs.
//
// Usage: node factory/test/e2e-local.mjs [ref] [--tests file.json] [--out dir]
// Needs Docker and both images (see factory/containers/*/Dockerfile).

import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { handle } from "../src/api.mjs";
import { runImportPipeline } from "../src/pipeline.mjs";
import * as db from "../src/db.mjs";
import { makeEnv } from "./helpers.mjs";
import { imageToolchain } from "../../tools/import/node/docker.mjs";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const ref = argv[0] && !argv[0].startsWith("--") ? argv[0] : "cargo:jsonxf";
const outDir = resolve(opt("--out", join(HERE, "..", ".e2e-out")));
const BUILDER = process.env.FACTORY_BUILDER_IMAGE || "userland-factory-builder:dev";
const QUALIFIER = process.env.FACTORY_QUALIFIER_IMAGE || "userland-factory-qualifier:dev";
// FACTORY_E2E_LIMITS=cloudflare gives each container the CPU and memory of its
// Cloudflare instance size (src/container.mjs), to reproduce resource failures.
const LIMITS = process.env.FACTORY_E2E_LIMITS === "cloudflare"
  ? { builder: ["--cpus", "1", "--memory", "4g", "--memory-swap", "4g"],
      qualifier: ["--cpus", process.env.FACTORY_E2E_QUALIFIER_CPUS || "0.5", "--memory", process.env.FACTORY_E2E_QUALIFIER_MEM || "4g", "--memory-swap", process.env.FACTORY_E2E_QUALIFIER_MEM || "4g"] }
  : { builder: [], qualifier: [] };
const log = (m) => console.error(`[e2e] ${m}`);

// ---- submission body --------------------------------------------------------
let tests = [], fixtures = {};
const testsFile = opt("--tests");
if (testsFile) {
  const doc = JSON.parse(readFileSync(resolve(testsFile), "utf8"));
  tests = doc.tests || doc;
  for (const t of tests) for (const f of t.fixtures || []) fixtures[f.from] = readFileSync(join(dirname(resolve(testsFile)), f.from)).toString("base64");
} else {
  const data = '{"b":[1,2,{"c":null}],"a":"x"}\n';
  tests = [
    { id: "pretty", argv: ["jsonxf", "-i", "/in/data.json"], fixtures: [{ from: "fixtures/data.json", to: "/in/data.json" }] },
    { id: "minify", argv: ["jsonxf", "-m", "-i", "/in/data.json"], fixtures: [{ from: "fixtures/data.json", to: "/in/data.json" }] },
  ];
  fixtures = { "fixtures/data.json": Buffer.from(data).toString("base64") };
}

// ---- environment --------------------------------------------------------------
const env = makeEnv({ GITHUB_TOKEN: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
const containers = [];
const cleanup = () => { for (const c of containers) { try { execFileSync("docker", ["rm", "-f", c], { stdio: "ignore" }); } catch { /* gone */ } } };
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

// Local HTTP server in front of the real handler.
const server = createServer(async (rq, rs) => {
  const chunks = [];
  for await (const c of rq) chunks.push(c);
  const body = Buffer.concat(chunks);
  const res = await handle(new Request(`http://${rq.headers.host}${rq.url}`, {
    method: rq.method, headers: rq.headers, body: ["GET", "HEAD"].includes(rq.method) ? undefined : body,
  }), env);
  rs.writeHead(res.status, Object.fromEntries(res.headers));
  rs.end(Buffer.from(await res.arrayBuffer()));
});
await new Promise((ok) => server.listen(0, "0.0.0.0", ok));
const port = server.address().port;
env.PUBLIC_URL = `http://host.docker.internal:${port}`;
log(`control plane on :${port}; images ${BUILDER} / ${QUALIFIER}`);

const toolchain = await imageToolchain(BUILDER);
const runtimeLock = JSON.parse(readFileSync(join(ROOT, "tools", "nano-runtime.lock.json"), "utf8"));

// One fresh container per attempt, in HTTP mode — as the Durable Object does.
async function startAttempt(role, request, callback) {
  const name = `factory-e2e-${request.attemptId}`.toLowerCase();
  const image = role === "qualifier" ? QUALIFIER : BUILDER;
  // FACTORY_E2E_MEASURE=1 keeps containers alive after their attempt so their
  // peak memory (cgroup memory.peak) can be read at the end.
  const exitFlag = process.env.FACTORY_E2E_MEASURE === "1" ? [] : ["-e", "EXECUTOR_EXIT_AFTER_ATTEMPT=1"];
  await exec("docker", ["run", "-d", "--init", "--name", name, ...LIMITS[role], ...exitFlag,"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::8080", image, "serve"]);
  containers.push(name);
  // Same exit watch as the Durable Object (src/container.mjs): a container that
  // dies while its attempt is open fails the attempt with its exit code.
  exec("docker", ["wait", name]).then(async ({ stdout }) => {
    const code = Number(stdout.trim());
    const oom = (await exec("docker", ["inspect", "--format", "{{.State.OOMKilled}}", name]).catch(() => ({ stdout: "?" }))).stdout.trim();
    log(`${role} container for ${request.attemptId} exited with ${code}${oom === "true" ? " (OOM-killed)" : ""}`);
    if (await db.recordContainerExit(env.DB, request.attemptId, request.fencing, code)) wake();
  }).catch(() => { /* removed during cleanup */ });
  const mapped =(await exec("docker", ["port", name, "8080/tcp"])).stdout.trim().split("\n")[0].split(":").pop();
  const base = `http://127.0.0.1:${mapped}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }
  const res = await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, callback }) });
  if (res.status !== 202) throw new Error(`executor refused: HTTP ${res.status} ${await res.text()}`);
  log(`started ${role} container for ${request.kind} ${request.attemptId}`);
  // A duplicate start of the same attempt is acknowledged, not run twice.
  const dup = await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, callback }) });
  if (dup.status !== 202 || !(await dup.json()).duplicate) throw new Error("duplicate start was not idempotent");
}

// Step driver: steps run inline; an event wait resolves when the API handler
// forwards the executor's callback (through the workflow binding double).
let wake = () => {};
env.IMPORT.create = async ({ id, params }) => { env.IMPORT.instances.set(id, { params }); return { id }; };
env.IMPORT.get = async () => ({ sendEvent: async () => wake(), terminate: async () => {}, status: async () => ({ status: "running" }) });
const step = {
  do: async (_name, fn) => fn(),
  sleep: async () => new Promise((r) => setTimeout(r, 1000)),
  waitForEvent: () => new Promise((ok, no) => { const t = setTimeout(() => no(new Error("timeout")), 15000); wake = () => { clearTimeout(t); ok({}); }; }),
};

let pr = null;
const deps = { runtimeLock, toolchain: { id: toolchain.id, digest: toolchain.digest }, fetchFn: fetch, startAttempt, proposePr: async (p) => { pr = p; return "local://not-opened"; } };

// ---- run ------------------------------------------------------------------------
const sub = await handle(new Request(`http://localhost/v1/imports`, { method: "POST", headers: { authorization: `Bearer ${env._operatorToken}`, "content-type": "application/json" }, body: JSON.stringify({ source: ref, tests, fixtures }) }), env);
if (sub.status !== 202) { console.error(await sub.text()); process.exit(1); }
const { id } = await sub.json();
log(`submitted ${ref} → import ${id}`);
const started = Date.now();
let out;
try { out = await runImportPipeline(env, { importId: id, generation: 1 }, step, deps); }
catch (e) { out = { status: "error", error: String(e.message || e) }; }

const row = await db.getImport(env.DB, id);
const attempts = await db.listAttempts(env.DB, id);
if (process.env.FACTORY_E2E_MEASURE === "1") {
  for (const c of containers) {
    const peak = await exec("docker", ["exec", c, "cat", "/sys/fs/cgroup/memory.peak"]).then((r) => `${Math.round(Number(r.stdout) / 1048576)} MiB`, () => "n/a (container gone)");
    console.log(`peak memory ${c}: ${peak}`);
  }
}
console.log(`\nimport ${id}: ${row.status}  (${Math.round((Date.now() - started) / 1000)}s)`);
for (const a of attempts) console.log(`  ${a.kind.padEnd(9)} ${(a.target || "").padEnd(22)} ${a.status}${a.failure_class ? ` (${a.failure_class}: ${a.failure_detail})` : ""}`);
const md = env.STAGING.objects.get(`reports/${id}.md`);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
if (md) writeFileSync(join(outDir, "report.md"), md);

let okAll = row.status === "awaiting-review" && !!pr;
if (pr) {
  for (const [path, v] of Object.entries(pr.files)) {
    const dest = join(outDir, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, typeof v === "string" ? v : v.bytes ? Buffer.from(v.bytes) : v.content);
  }
  console.log(`PR "${pr.title}" would contain ${Object.keys(pr.files).length} files → ${outDir}`);
  const recipe = join(outDir, "recipes", row.name);
  try { console.log(execFileSync("node", [join(ROOT, "tools/import/check-lock.mjs"), recipe], { encoding: "utf8" }).trim()); }
  catch (e) { okAll = false; console.log(e.stdout || e.message); }
  okAll = okAll && existsSync(join(recipe, "test", "run.json"));
}
// Every object the untrusted side wrote went through token-scoped endpoints.
const keys = [...env.STAGING.objects.keys()];
console.log(`staging objects: ${keys.filter((k) => k.startsWith("candidates/")).length} candidates, ${keys.filter((k) => k.startsWith("attempts/")).length} attempt objects, ${keys.filter((k) => k.startsWith("fixtures/")).length} fixtures`);
console.log(okAll ? "E2E OK" : `E2E FAILED (${out.status}${out.error ? `: ${out.error}` : ""})`);
server.close();
cleanup();
process.exit(okAll ? 0 : 1);
