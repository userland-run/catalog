#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Import-factory executor (ADR-0005). Runs ONE attempt inside the builder
// container and reports a BuildResult. Two attempt kinds:
//
//   build      run the generated build.sh → candidate artifact in the store
//   reference  build the same pinned source for the build host and run the
//              tests natively → expected exit code + stdout sha256 (ADR-0015)
//
// Everything the attempt runs is untrusted. The executor therefore:
//   - runs as the image's unprivileged user and holds no credentials beyond
//     the scoped store/callback token it is handed for this attempt;
//   - passes a fixed, minimal environment to the build (nothing inherited);
//   - spawns argv arrays, never interpolated shell strings;
//   - enforces wall-clock, output-size and log-size limits;
//   - never judges compatibility: validation and qualification happen
//     elsewhere, on the artifact bytes, by the qualifier.
//
// Modes:
//   executor.mjs run <request.json> <store-dir>     one attempt, filesystem store
//   executor.mjs serve                              HTTP (Cloudflare Containers):
//        POST /run {request, callback:{url, token}}  → 202, runs in the background
//        GET  /status                                → current attempt state
//        GET  /healthz
//      With EXECUTOR_EXIT_AFTER_ATTEMPT=1 the process exits once the attempt's
//      result has been delivered, so the container stops (and stops billing).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyFailure } from "../core/report.mjs";
import { FsStore } from "./store-fs.mjs";
import { HttpStore } from "./store-http.mjs";

const TOOLS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REQUEST_SCHEMA = 1;

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BIN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateRequest(req) {
  const bad = (m) => { throw Object.assign(new Error(`bad request: ${m}`), { code: "bad-request" }); };
  if (!req || req.schema !== REQUEST_SCHEMA) bad(`schema must be ${REQUEST_SCHEMA}`);
  if (!ID.test(req.attemptId || "")) bad("attemptId");
  if (!["build", "reference", "qualify"].includes(req.kind)) bad("kind");
  if (!NAME.test(req.name || "")) bad("name");
  if (!BIN.test(req.bin || "")) bad("bin");
  if (!Number.isInteger(req.fencing) || req.fencing < 0) bad("fencing token");
  if (req.kind === "qualify") {
    if (!/^[0-9a-f]{64}$/.test(req.artifactSha256 || "")) bad("artifactSha256");
    if (!req.attempt || !req.resolved || !Array.isArray(req.tests)) bad("qualify payload");
    return req;
  }
  const script = req.kind === "build" ? "build.sh" : "reference.sh";
  if (!req.files || typeof req.files[script] !== "string") bad(`files["${script}"]`);
  for (const [k, v] of Object.entries(req.files)) {
    if (!/^[A-Za-z0-9._-]+$/.test(k) || typeof v !== "string" || v.length > 256 * 1024) bad(`files entry ${k}`);
  }
  const l = req.limits || {};
  for (const k of ["wallSeconds", "outputBytes", "logBytes"]) if (!(Number(l[k]) > 0)) bad(`limits.${k}`);
  if (req.kind === "reference") {
    if (!Array.isArray(req.tests) || req.tests.length === 0) bad("tests");
    for (const t of req.tests) {
      if (!Array.isArray(t.argv) || t.argv[0] !== req.bin) bad(`test ${t.id}: argv`);
      for (const f of t.fixtures || []) {
        if (!/^[0-9a-f]{64}$/.test(f.sha256 || "")) bad(`test ${t.id}: fixture sha256`);
        if (typeof f.to !== "string" || !f.to.startsWith("/in/") || f.to.split("/").includes("..")) bad(`test ${t.id}: fixture target`);
      }
      if (t.cwd !== undefined && !(t.cwd === "/in" || t.cwd.startsWith("/in/")) ) bad(`test ${t.id}: cwd`);
    }
  }
  return req;
}

// A fixed environment for untrusted processes. Nothing is inherited, so a
// credential present in the executor's own environment cannot leak into a build.
function buildEnv(home) {
  const pick = (k, d) => process.env[k] || d;
  return {
    HOME: home,
    PATH: pick("PATH", "/usr/local/bin:/usr/bin:/bin"),
    CARGO_HOME: pick("CARGO_HOME", join(home, ".cargo")),
    RUSTUP_HOME: pick("RUSTUP_HOME", join(home, ".rustup")),
    GOPATH: pick("GOPATH", join(home, "go")),
    GOTOOLCHAIN: "local",
    LANG: "C.UTF-8",
    CARGO_TERM_COLOR: "never",
    CARGO_NET_RETRY: "3",
    TERM: "dumb",
  };
}

/** Run a process with a wall limit and a size-capped combined log. Kills the whole process group on timeout. */
function runLogged(cmd, args, { cwd, env, wallMs, logPath, logBytes, signal }) {
  return new Promise((done) => {
    const log = createWriteStream(logPath, { flags: "a" });
    let written = 0, truncated = false, timedOut = false, canceled = false;
    const write = (chunk) => {
      if (truncated) return;
      if (written + chunk.length > logBytes) {
        log.write(chunk.subarray(0, Math.max(0, logBytes - written)));
        log.write(`\n[log truncated at ${logBytes} bytes]\n`);
        truncated = true;
        return;
      }
      written += chunk.length;
      log.write(chunk);
    };
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, wallMs);
    const onAbort = () => { canceled = true; killGroup(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", write);
    child.stderr.on("data", write);
    child.on("error", (e) => write(Buffer.from(`\n[spawn error: ${e.message}]\n`)));
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (timedOut) log.write(`\n[killed: exceeded wall limit of ${Math.round(wallMs / 1000)}s]\n`);
      log.end(() => done({ code, signal: sig, timedOut, canceled, truncated }));
    });
  });
}

/** Run a test natively, capturing stdout (hashed) and a stderr preview. */
function runCaptured(file, argv, { cwd, env, stdin, wallMs, maxStdout }) {
  return new Promise((done) => {
    const hash = createHash("sha256");
    let stdoutBytes = 0, overflow = false, timedOut = false;
    const errChunks = []; let errLen = 0;
    const child = spawn(file, argv.slice(1), { cwd, env, argv0: argv[0], detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, wallMs);
    child.stdout.on("data", (c) => {
      stdoutBytes += c.length;
      if (stdoutBytes > maxStdout) { overflow = true; killGroup(); return; }
      hash.update(c);
    });
    child.stderr.on("data", (c) => { if (errLen < 4096) { errChunks.push(c); errLen += c.length; } });
    child.stdin.on("error", () => { /* EPIPE: the program did not read stdin */ });
    child.stdin.end(stdin !== undefined ? Buffer.from(stdin) : undefined);
    child.on("error", (e) => { clearTimeout(timer); done({ error: e.message }); });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      done({
        exitCode: code, signal: sig, timedOut, overflow, stdoutBytes,
        stdoutSha256: hash.digest("hex"),
        stderrPreview: Buffer.concat(errChunks).toString("utf8").slice(0, 2000),
      });
    });
  });
}

function emptyDir(dir) {
  for (const e of readdirSync(dir)) rmSync(join(dir, e), { recursive: true, force: true });
}

function readToolchain() {
  for (const p of [process.env.FACTORY_TOOLCHAIN, "/opt/toolchain.json"]) {
    if (p && existsSync(p)) {
      const versions = JSON.parse(readFileSync(p, "utf8"));
      // sorted-key JSON: same bytes as core/canonical.mjs for this flat object
      const canon = JSON.stringify(Object.fromEntries(Object.keys(versions).sort().map((k) => [k, versions[k]])));
      return { id: versions.id, digest: createHash("sha256").update(canon).digest("hex"), versions };
    }
  }
  return { id: "local-unpinned", digest: createHash("sha256").update("local-unpinned").digest("hex"), versions: {} };
}

/**
 * Run one attempt. Never throws for a failing build: the outcome is the result.
 * @returns BuildResult
 */
export async function runAttempt(request, store, { workRoot = process.env.FACTORY_WORK || "/work", signal, onProgress = () => {} } = {}) {
  const req = validateRequest(request);
  if (req.kind === "qualify") {
    // Qualification runs only in the qualifier image (pinned nano runtime +
    // catalog harness), never next to a build. FACTORY_ROLE is baked into the image.
    if (process.env.FACTORY_ROLE !== "qualifier") throw Object.assign(new Error("this executor is not a qualifier"), { code: "wrong-role" });
    const { runQualify } = await import("./qualify-attempt.mjs");
    return runQualify(req, store, { workRoot });
  }
  if (process.env.FACTORY_ROLE === "qualifier") throw Object.assign(new Error("the qualifier does not run builds"), { code: "wrong-role" });
  const started = Date.now();
  const toolchain = readToolchain();
  const work = join(workRoot, req.attemptId);
  rmSync(work, { recursive: true, force: true });
  const recipeDir = join(work, "recipes", req.name);
  mkdirSync(recipeDir, { recursive: true });
  mkdirSync(join(work, "tools", "lib"), { recursive: true });
  copyFileSync(join(TOOLS_ROOT, "lib", "recipe-pin.sh"), join(work, "tools", "lib", "recipe-pin.sh"));
  for (const [name, content] of Object.entries(req.files)) writeFileSync(join(recipeDir, name), content);
  const home = join(work, "home");
  mkdirSync(home, { recursive: true });

  const logPath = join(work, "attempt.log");
  writeFileSync(logPath, `[executor] attempt ${req.attemptId} kind=${req.kind} name=${req.name} toolchain=${toolchain.id}\n`);
  const base = { schema: REQUEST_SCHEMA, attemptId: req.attemptId, fencing: req.fencing, kind: req.kind, toolchain };
  const finish = async (fields) => {
    const logKey = `attempts/${req.attemptId}/log`;
    await store.put(logKey, readFileSync(logPath));
    const result = { ...base, ...fields, logKey, durationMs: Date.now() - started };
    await store.putJson(`attempts/${req.attemptId}/result.json`, result);
    if (!process.env.FACTORY_KEEP_WORK) rmSync(work, { recursive: true, force: true });
    return result;
  };

  const script = req.kind === "build" ? "build.sh" : "reference.sh";
  chmodSync(join(recipeDir, script), 0o755);
  onProgress("running");
  // In the builder image HOME is the image user's home (toolchains live there).
  const env = buildEnv(process.env.HOME || home);
  const r = await runLogged("bash", [join(recipeDir, script)], {
    cwd: recipeDir, env, wallMs: req.limits.wallSeconds * 1000, logPath, logBytes: req.limits.logBytes, signal,
  });
  if (r.canceled) return finish({ status: "canceled" });
  if (r.timedOut) return finish({ status: "timed_out", failure: classifyFailure("", { timedOut: true }) });
  if (r.code !== 0) {
    return finish({ status: "failed", exitCode: r.code, failure: classifyFailure(readFileSync(logPath, "utf8")) });
  }

  if (req.kind === "build") {
    const outFile = join(recipeDir, "out", req.bin);
    if (!existsSync(outFile) || !statSync(outFile).isFile())
      return finish({ status: "failed", failure: { class: "missing-binary", retryable: false, detail: `build.sh succeeded but produced no out/${req.bin}` } });
    const size = statSync(outFile).size;
    if (size > req.limits.outputBytes)
      return finish({ status: "failed", failure: { class: "resource-budget", retryable: false, detail: `artifact is ${size} bytes, limit ${req.limits.outputBytes}` } });
    const extra = readdirSync(join(recipeDir, "out")).filter((n) => n !== req.bin);
    const cas = await store.putCas("candidates", readFileSync(outFile));
    return finish({ status: "built", artifactSha256: cas.sha256, artifactKey: cas.key, artifactSize: cas.size, ...(extra.length ? { unexpectedOutputs: extra } : {}) });
  }

  // kind === "reference": run every test against the native build.
  const refBin = join(recipeDir, "ref", req.bin);
  if (!existsSync(refBin))
    return finish({ status: "failed", failure: { class: "missing-binary", retryable: false, detail: `reference.sh succeeded but produced no ref/${req.bin}` } });
  const fixtureRoot = "/in";
  if (!existsSync(fixtureRoot)) return finish({ status: "failed", failure: { class: "executor", retryable: false, detail: `${fixtureRoot} does not exist in this environment` } });
  const results = [];
  for (const t of req.tests) {
    emptyDir(fixtureRoot);
    for (const f of t.fixtures || []) {
      mkdirSync(dirname(f.to), { recursive: true });
      writeFileSync(f.to, await store.getCas("fixtures", f.sha256));
    }
    const res = await runCaptured(refBin, t.argv, {
      cwd: t.cwd || "/", env: { LANG: "C" }, stdin: t.stdin, wallMs: 60_000, maxStdout: 64 * 1024 * 1024,
    });
    results.push({ id: t.id, ...res });
    onProgress(`test ${t.id}`);
  }
  emptyDir(fixtureRoot);
  return finish({ status: "built", reference: results, referenceBinarySha256: createHash("sha256").update(readFileSync(refBin)).digest("hex") });
}

// ---------------------------------------------------------------------------
// Entrypoints
// ---------------------------------------------------------------------------

async function cliRun([reqPath, storeDir]) {
  if (!reqPath || !storeDir) { console.error("usage: executor.mjs run <request.json> <store-dir>"); process.exit(2); }
  const request = JSON.parse(readFileSync(reqPath, "utf8"));
  const result = await runAttempt(request, new FsStore(storeDir));
  console.log(JSON.stringify({ attemptId: result.attemptId, status: result.status, failure: result.failure, artifactSha256: result.artifactSha256 }));
  process.exit(0); // the attempt outcome is in the result, not the exit code
}

function serve() {
  const port = Number(process.env.PORT || 8080);
  const exitAfterAttempt = process.env.EXECUTOR_EXIT_AFTER_ATTEMPT === "1";
  let current = null; // { attemptId, fencing, state, startedAt, abort }
  const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") return json(res, 200, { ok: true });
    if (req.method === "GET" && req.url === "/status") {
      return json(res, 200, current ? { attemptId: current.attemptId, fencing: current.fencing, state: current.state, startedAt: current.startedAt, heartbeatAt: Date.now() } : { state: "idle" });
    }
    if (req.method === "POST" && req.url === "/cancel") {
      current?.abort.abort();
      return json(res, 202, { canceled: !!current });
    }
    if (req.method === "POST" && req.url === "/run") {
      const chunks = []; let len = 0;
      req.on("data", (c) => { len += c.length; if (len > 4 * 1024 * 1024) req.destroy(); else chunks.push(c); });
      req.on("end", () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); validateRequest(body.request); }
        catch (e) { return json(res, 400, { error: String(e.message || e) }); }
        const { request, callback } = body;
        if (!callback || !/^https?:\/\//.test(callback.url || "") || typeof callback.token !== "string") return json(res, 400, { error: "callback {url, token} required" });
        // One attempt per container. A duplicate start of the SAME attempt and
        // fencing token is acknowledged idempotently; anything else is refused.
        if (current && current.state !== "done") {
          if (current.attemptId === request.attemptId && current.fencing === request.fencing) return json(res, 202, { accepted: true, duplicate: true });
          return json(res, 409, { error: "executor busy", attemptId: current.attemptId });
        }
        const abort = new AbortController();
        current = { attemptId: request.attemptId, fencing: request.fencing, state: "starting", startedAt: Date.now(), abort };
        json(res, 202, { accepted: true });
        const store = new HttpStore(callback.url, callback.token);
        const cbBase = callback.url.replace(/\/$/, "");
        const post = (result) => fetch(`${cbBase}/result`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${callback.token}` }, body: JSON.stringify(result),
        });
        // Heartbeat: right away, then every 30 s while the attempt runs. The
        // control plane fails a running attempt whose heartbeat stops.
        const beat = () => fetch(`${cbBase}/heartbeat`, { method: "POST", headers: { authorization: `Bearer ${callback.token}` } }).catch(() => {});
        beat();
        const beats = setInterval(beat, 30_000);
        runAttempt(request, store, { signal: abort.signal, onProgress: (s) => { current.state = s; } })
          .catch((e) => ({ schema: REQUEST_SCHEMA, attemptId: request.attemptId, fencing: request.fencing, kind: request.kind, status: "failed", failure: { class: "executor", retryable: true, detail: String(e.message || e).slice(0, 300) } }))
          .then(async (result) => {
            clearInterval(beats);
            current.state = "done";
            // The control plane also reconciles from durable state, so a lost
            // callback is recoverable; still retry a few times here.
            try {
              for (let i = 0; i < 5; i++) {
                try { const r = await post(result); if (r.ok || r.status === 409) return; } catch { /* retry */ }
                await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
              }
            } finally {
              // On Cloudflare a container is billed while it runs, and each
              // container serves exactly one attempt. Exiting once the result is
              // handed over (or given up on) stops the instance right away
              // instead of after the inactivity timeout.
              if (exitAfterAttempt) process.exit(0);
            }
          });
      });
      return;
    }
    json(res, 404, { error: "not found" });
  });
  server.listen(port, () => console.error(`[executor] listening on :${port}`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "run") cliRun(rest).catch((e) => { console.error(`executor error: ${e.message}`); process.exit(1); });
  else if (mode === "serve" || mode === undefined) serve();
  else { console.error("usage: executor.mjs run <request.json> <store-dir> | serve"); process.exit(2); }
}
