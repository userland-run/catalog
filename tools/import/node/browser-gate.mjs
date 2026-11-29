#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Gate G7 — browser integration (ADR-0007, spec §9.3). Headless Node execution
// is not evidence of browser behaviour, so a qualified candidate is taken
// through the path a user's browser takes:
//
//   1. package the candidate with the catalog's own packager (tools/package.mjs)
//      and sign it with a THROWAWAY key generated for this run;
//   2. serve the resulting CAS + signed index from a local static origin, with
//      cross-origin isolation headers, next to the SDK and the pinned nano.wasm;
//   3. in headless Chromium: create a VM, point the SDK's catalog client at that
//      origin and key, `installApp()` (index + manifest signature verification,
//      chunk hash verification), stage the test fixtures, and run every test;
//   4. compare exit code and stdout sha256 with the upstream reference;
//   5. cut off the catalog origin and run again: an installed app must not need it.
//
// The production signing key is never involved, and nothing is published.
//
// Usage: node tools/import/node/browser-gate.mjs <import-id> [--channel chrome] [--headed]
//   Needs `playwright-core` (devDependency) and a Chromium: either
//   `npx playwright-core install chromium` (the pinned build, used in CI) or
//   --channel chrome to drive the locally installed Chrome.
//
// Library: runBrowserGate({ importDir, store, runtimeDir, ... }) → gate result

import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeManifest } from "../../lib/manifest.mjs";
import { factoryPaths, CATALOG_ROOT } from "./import.mjs";
import { FsStore } from "./store-fs.mjs";
import { ensureRuntime, stageRuntime } from "./runtime.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS = resolve(HERE, "../..");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const TIER = { "elf-app": "riscv", "wasm-app": "wasm", "node-app": "node", "boa-app": "boa" };

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".map": "application/json" };

/** Static server with the headers SharedArrayBuffer needs. `roots` maps URL prefixes to directories. */
function serve(roots, extra = {}) {
  const server = createServer((rq, rs) => {
    const url = new URL(rq.url, "http://x");
    const headers = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };
    if (extra[url.pathname]) { rs.writeHead(200, { ...headers, "content-type": MIME[extname(url.pathname)] || "text/html; charset=utf-8" }); return rs.end(extra[url.pathname]); }
    for (const [prefix, dir] of Object.entries(roots)) {
      if (!url.pathname.startsWith(prefix)) continue;
      const rel = normalize(decodeURIComponent(url.pathname.slice(prefix.length)));
      const file = resolve(dir, "." + sep + rel);
      if (!file.startsWith(resolve(dir) + sep) || !existsSync(file) || !statSync(file).isFile()) break;
      rs.writeHead(200, { ...headers, "content-type": MIME[extname(file)] || "application/octet-stream" });
      return rs.end(readFileSync(file));
    }
    rs.writeHead(404, headers); rs.end("not found");
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// The page: everything the browser does, returning plain data.
const PAGE = `<!doctype html><meta charset="utf-8"><title>factory G7</title><script type="module">
import { createNano } from "/sdk/index.js";
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
window.runGate = async (spec) => {
  const out = { isolated: self.crossOriginIsolated, steps: {} };
  let t = performance.now();
  const nano = await createNano({ image: { wasm: "/runtime/nano.wasm", ...(spec.busybox ? { busybox: "/runtime/busybox" } : {}) }, ramMB: 512 });
  out.steps.bootMs = Math.round(performance.now() - t);
  nano.catalog({ cdn: { baseUrl: location.origin + "/catalog" }, publicKeyB64: spec.publicKeyB64 });
  t = performance.now();
  const manifest = await nano.installApp(spec.ref);
  out.steps.installMs = Math.round(performance.now() - t);
  out.manifest = { name: manifest.name, version: manifest.version, kind: manifest.kind || "elf-app", size: manifest.size };
  const runAll = async () => {
    const results = [];
    for (const test of spec.tests) {
      for (const f of test.fixtures) {
        try { nano.fs.mkdirp?.(f.to.slice(0, f.to.lastIndexOf("/")) || "/"); } catch {}
        nano.fs.writeFile(f.to, b64(f.b64));
      }
      const t0 = performance.now();
      let exitCode, bytes;
      if (spec.kind === "wasm-app") {
        const r = await nano.execWasmApp(test.argv, { cwd: test.cwd || "/" });
        exitCode = r.exitCode; bytes = r.stdoutBytes ?? new TextEncoder().encode(r.stdout || "");
      } else {
        const r = await nano.exec(test.argv);
        exitCode = r.exitCode; bytes = new TextEncoder().encode(r.stdout || "");
      }
      results.push({ id: test.id, exitCode, stdoutSha256: await sha(bytes), stdoutBytes: bytes.length, ms: Math.round(performance.now() - t0) });
    }
    return results;
  };
  out.online = await runAll();
  window.runOffline = async () => runAll();
  return out;
};
window.gateReady = true;
</script>`;

/**
 * @param {object} o
 *   name, version, kind, bin   the app
 *   artifactPath               candidate bytes
 *   recipeDir                  generated recipe (<…>/recipe/<name>) — recipe.toml + test/
 *   tests                      [{id, argv, cwd?, fixtures:[{from,to}], expect:{exitCode,stdoutSha256}}]
 *   runtimeDir                 staged runtime (nano.wasm)
 *   channel, headed            Chromium selection
 * @returns {{status:"pass"|"fail"|"skip", detail:string, metrics?:object, tests?:object[]}}
 */
export async function runBrowserGate(o) {
  let chromium;
  try {
    const require = createRequire(join(CATALOG_ROOT, "package.json"));
    ({ chromium } = require("playwright-core"));
  } catch { return { status: "skip", detail: "playwright-core is not installed (npm i -D playwright-core)" }; }

  const work = mkdtempSync(join(tmpdir(), "factory-g7-"));
  let server, browser;
  try {
    // ---- 1. package + sign with a throwaway key --------------------------------
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privB64 = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    const pubB64 = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
    const art = join(work, "artifacts", `build-${o.name}`);
    mkdirSync(join(art, "out"), { recursive: true });
    cpSync(o.artifactPath, join(art, "out", o.bin));
    chmodSync(join(art, "out", o.bin), 0o755);
    const primary = o.tests.find((t) => !t.smoke) || o.tests[0];
    writeFileSync(join(art, "verdict.json"), JSON.stringify({ loaded: true, exitCode: primary.expect.exitCode, stdoutSha256: primary.expect.stdoutSha256, faulted: false, enosys: false, syscalls: {}, instructions: 0, wallMs: 0 }));
    const recipes = join(work, "recipes");
    cpSync(o.recipeDir, join(recipes, o.name), { recursive: true });
    const dist = join(work, "dist");
    execFileSync("node", [join(TOOLS, "package.mjs"), join(work, "artifacts"), "--out", dist, "--recipes", recipes], { env: { ...process.env, CATALOG_SIGNING_KEY: privB64 }, stdio: ["ignore", "pipe", "pipe"] });
    const manifests = JSON.parse(readFileSync(join(dist, "manifests.json"), "utf8"));
    const m = manifests.find((x) => x.name === o.name);
    if (!m) return { status: "fail", detail: "the packager produced no manifest for this app" };
    const ref = `${m.name}@${m.version}`;
    const { manifest: index } = finalizeManifest({
      generation: 1, nano_min_version: o.nanoVersion,
      apps: { [ref]: m.manifestSha },
      appMeta: { [ref]: { tier: TIER[m.kind || "elf-app"] || "riscv", kind: m.kind || "elf-app", abi: m.abi } },
    }, privateKey);
    writeFileSync(join(dist, "index.json"), JSON.stringify(index));
    const casBytes = readdirSync(join(dist, "cas")).reduce((n, f) => n + statSync(join(dist, "cas", f)).size, 0);

    // ---- 2. static origin ---------------------------------------------------------
    // The SDK package only exports ESM entry points; serve its dist/ directly.
    const sdkDist = join(CATALOG_ROOT, "node_modules", "@userland-run", "nano-sdk", "dist");
    if (!existsSync(join(sdkDist, "index.js"))) return { status: "skip", detail: "@userland-run/nano-sdk is not installed (npm ci)" };
    server = await serve({ "/catalog/": dist, "/sdk/": sdkDist, "/runtime/": o.runtimeDir }, { "/": PAGE });
    const origin = `http://127.0.0.1:${server.address().port}`;

    // ---- 3. browser ------------------------------------------------------------------
    try { browser = await chromium.launch({ headless: !o.headed, ...(o.channel ? { channel: o.channel } : {}) }); }
    catch (e) { return { status: "skip", detail: `no Chromium available (${String(e.message).split("\n")[0]}) — run \`npx playwright-core install chromium\` or pass --channel chrome` }; }
    const context = await browser.newContext();
    const page = await context.newPage();
    const consoleErrors = [];
    page.on("pageerror", (e) => consoleErrors.push(String(e.message).slice(0, 300)));
    await page.goto(origin + "/");
    await page.waitForFunction(() => window.gateReady === true, null, { timeout: 30_000 });
    const spec = {
      ref, kind: o.kind, publicKeyB64: pubB64, busybox: o.kind === "elf-app",
      tests: o.tests.map((t) => ({ id: t.id, argv: t.argv, cwd: t.cwd, fixtures: (t.fixtures || []).map((f) => ({ to: f.to, b64: readFileSync(join(o.recipeDir, "test", f.from)).toString("base64") })) })),
    };
    let res;
    try { res = await page.evaluate((s) => window.runGate(s), spec); }
    catch (e) { return { status: "fail", detail: `install or run failed in the browser: ${String(e.message).split("\n")[0].slice(0, 300)}${consoleErrors.length ? ` (page errors: ${consoleErrors.join(" | ")})` : ""}` }; }

    // ---- 4. compare with the upstream reference ----------------------------------------
    const cmp = (rows) => rows.map((r) => {
      const t = o.tests.find((x) => x.id === r.id);
      const same = r.stdoutSha256 === t.expect.stdoutSha256;
      // A smoke test (`--version`) must start and exit as upstream; its text may
      // legitimately vary with the host engine (e.g. reported CPU features), so
      // a difference there is noted, not failed — the same rule as gate G2.
      return { ...r, expected: t.expect, smoke: !!t.smoke, textDiffers: !same, match: r.exitCode === t.expect.exitCode && (same || !!t.smoke) };
    });
    const online = cmp(res.online);

    // ---- 5. offline rerun: no request may leave once the app is installed ---------------
    // "Offline" here means the catalog origin is gone: every request to the CAS
    // or the index is refused. The page's own runtime assets (SDK worker
    // scripts, nano.wasm) stay reachable — in a deployment they come from the
    // embedding site and its cache, not from the catalog.
    let catalogRequests = 0;
    await context.route("**/catalog/**", (route) => { catalogRequests++; return route.abort("internetdisconnected"); });
    let offline = [];
    let offlineError = null;
    try { offline = cmp(await page.evaluate(() => window.runOffline())); } catch (e) { offlineError = String(e.message).split("\n")[0].slice(0, 200); }
    const offlineRequests = catalogRequests;

    const metrics = { bootMs: res.steps.bootMs, installMs: res.steps.installMs, casBytes, crossOriginIsolated: res.isolated, offlineRequests, browser: browser.version() };
    const tests = online.map((r) => ({ id: r.id, exitCode: r.exitCode, stdoutSha256: r.stdoutSha256, ms: r.ms, match: r.match, offlineMatch: offline.find((x) => x.id === r.id)?.match ?? null }));
    const bad = online.find((r) => !r.match);
    if (!res.isolated) return { status: "fail", detail: "page was not cross-origin isolated", metrics, tests };
    if (res.manifest.name !== o.name) return { status: "fail", detail: "installed manifest is for another app", metrics, tests };
    if (bad) return { status: "fail", detail: `test ${bad.id} in the browser: exit ${bad.exitCode} (expected ${bad.expected.exitCode}), stdout ${bad.stdoutSha256.slice(0, 12)}… (expected ${bad.expected.stdoutSha256.slice(0, 12)}…)`, metrics, tests };
    if (offlineError) return { status: "fail", detail: `rerun without the catalog origin failed: ${offlineError}`, metrics, tests };
    if (offlineRequests > 0) return { status: "fail", detail: `the installed app made ${offlineRequests} request(s) to the catalog origin when run again`, metrics, tests };
    const badOff = offline.find((r) => !r.match);
    if (badOff) return { status: "fail", detail: `test ${badOff.id} gives a different result without the catalog origin: exit ${badOff.exitCode} (expected ${badOff.expected.exitCode}), ${badOff.stdoutBytes} bytes of stdout`, metrics, tests };
    const smokeNote = online.filter((r) => r.smoke && r.textDiffers).map((r) => r.id);
    return {
      status: "pass", metrics, tests, notes: smokeNote.length ? [`smoke test output differs from the headless run: ${smokeNote.join(", ")}`] : [],
      detail: `Chromium ${browser.version()}: signed install via the SDK (${casBytes} bytes of CAS, ${res.steps.installMs} ms), ${online.length} tests match upstream, and again with the catalog origin cut off (${offlineRequests} catalog requests attempted); VM boot ${res.steps.bootMs} ms${smokeNote.length ? `; note: \`${smokeNote.join(", ")}\` smoke output text differs from upstream in the browser` : ""}`,
    };
  } finally {
    try { await browser?.close(); } catch { /* */ }
    try { server?.close(); } catch { /* */ }
    rmSync(work, { recursive: true, force: true });
  }
}

/** Run G7 for a finished local import and fold the result into its report. */
export async function gateImport(importId, { channel, headed, root = CATALOG_ROOT } = {}) {
  const paths = factoryPaths(root);
  const dir = readdirSync(paths.imports).filter((d) => d.startsWith(importId)).map((d) => join(paths.imports, d))[0];
  if (!dir) throw Object.assign(new Error(`no import matches ${importId}`), { code: "not-found" });
  const record = JSON.parse(readFileSync(join(dir, "import.json"), "utf8"));
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  if (!report.selected) throw Object.assign(new Error("this import has no qualified candidate"), { code: "not-qualified" });
  const attempt = report.attempts.find((a) => a.target === report.selected.target);
  const recipeDir = join(dir, "recipe", record.name);
  const ft = JSON.parse(readFileSync(join(recipeDir, "test", "factory-tests.json"), "utf8")).tests;
  const bin = ft[0].argv[0];
  await stageRuntime(paths.runtime);
  if (attempt.kind === "elf-app") {
    // The SDK execs an elf-app through the guest shell, so the VM needs BusyBox.
    const bb = await ensureRuntime("0.1.0", ["busybox"]);
    cpSync(bb.files.busybox, join(paths.runtime, "busybox"));
  }
  const store = new FsStore(paths.store);
  const g7 = await runBrowserGate({
    name: record.name, version: record.version, kind: attempt.kind, bin, nanoVersion: report.runtime.version,
    artifactPath: store.path(`candidates/${attempt.artifact.sha256}`), recipeDir, tests: ft, runtimeDir: paths.runtime, channel, headed,
  });
  attempt.gates.G7 = { status: g7.status, detail: g7.detail };
  attempt.browser = { metrics: g7.metrics || null, tests: g7.tests || null };
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  const { renderReport } = await import("../core/report.mjs");
  writeFileSync(join(dir, "report.md"), renderReport(report));
  return { dir, record, g7 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const id = args.find((a) => !a.startsWith("--"));
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  if (!id) { console.error("usage: browser-gate.mjs <import-id> [--channel chrome] [--headed]"); process.exit(2); }
  gateImport(id, { channel: opt("--channel"), headed: args.includes("--headed") }).then(
    ({ record, g7 }) => { console.log(`G7 ${g7.status.toUpperCase()}  ${record.name} ${record.version}: ${g7.detail}`); process.exit(g7.status === "fail" ? 1 : 0); },
    (e) => { console.error(`error: ${e.code ? `${e.code}: ` : ""}${e.message}`); process.exit(1); },
  );
}
