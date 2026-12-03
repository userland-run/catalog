#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// userland catalog import — turn an upstream reference into a qualified recipe.
//
//   node tools/import/cli.mjs triage <ref>          which engines can run it — no build, no Docker
//   node tools/import/cli.mjs add <ref> [options]
//   node tools/import/cli.mjs list
//   node tools/import/cli.mjs status  <id>
//   node tools/import/cli.mjs explain <id>          the compatibility report
//   node tools/import/cli.mjs logs    <id> [attempt]
//   node tools/import/cli.mjs retry   <id>          re-run an import (same request)
//   node tools/import/cli.mjs browser-gate <id> [--channel chrome]   G7: install + run in headless Chromium
//   node tools/import/cli.mjs write   <id> [--force] copy the qualified recipe into recipes/
//
// References:
//   github:<owner>/<repo>[@<tag>]     cargo:<crate>[@<version>]     go:<pkg-path>@<version>
//
// Options for `add`:
//   --tests <file.json>     functional tests: {"tests":[{"id","argv":[bin,…],"fixtures":[{"from","to"}],"stdin","cwd"}]}
//                           fixture `from` paths are relative to the file; `to` must be under /in/
//   --test '<bin> args…'    one fixture-less functional test (whitespace-split); repeatable
//   --bin <name>            binary to build        --pkg <./cmd/x>   Go main package
//   --targets a,b           restrict targets (wasm32-wasip1, riscv64gc-linux-musl)
//   --features f1,f2  --no-default-features  --cargo-package <p>    Rust build selection
//   --name <recipe-name>  --topics A,B  --select <target>  --policy <id>
//   --image <builder-image>  --force  --write  --verbose
//   --all-targets           keep building after the first target qualifies (default: stop)
//   --force-engine e1,e2    attempt engines the triage rules out (riscv, wasm)
//
// Builds run in the pinned builder image (factory/containers/builder). Nothing
// is pushed, published or signed by this tool: its output is a recipe for review.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runImport, writeRecipe, factoryPaths, CATALOG_ROOT } from "./node/import.mjs";
import { dockerAvailable } from "./node/docker.mjs";
import { FsStore } from "./node/store-fs.mjs";
import { parseRef } from "./core/ref.mjs";
import { resolve as resolveSource } from "./core/resolve.mjs";
import { triage, orderEngines } from "./core/triage/index.mjs";
import { gatherEvidence } from "./core/triage/evidence.mjs";
import "./core/triage/extractors.mjs";
import { profilesFor } from "./engines/profiles.mjs";

const BOOL = new Set(["force", "write", "verbose", "no-default-features", "help", "all-targets", "json"]);
const MULTI = new Set(["test"]);

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) { a._.push(t); continue; }
    const k = t.slice(2);
    if (BOOL.has(k)) { a[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined) die(`option --${k} needs a value`, 2);
    if (MULTI.has(k)) (a[k] ||= []).push(v); else a[k] = v;
  }
  return a;
}

function die(msg, code = 1) { console.error(`error: ${msg}`); process.exit(code); }
const usage = () => { console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(3, 32).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); };

function findImport(id) {
  const { imports } = factoryPaths();
  if (!existsSync(imports)) die("no imports yet");
  const hits = readdirSync(imports).filter((d) => d.startsWith(id));
  if (hits.length === 0) die(`no import matches ${id}`);
  if (hits.length > 1) die(`${id} is ambiguous (${hits.join(", ")})`);
  const dir = join(imports, hits[0]);
  return { dir, record: JSON.parse(readFileSync(join(dir, "import.json"), "utf8")) };
}

function summary(r) {
  const rep = r.report;
  const lines = [`import ${r.record.id}  ${r.record.source}  →  ${r.record.name} ${r.record.version}`, `status: ${r.record.status}${r.reused ? " (existing job reused)" : ""}`];
  for (const a of rep?.attempts || []) lines.push(`  ${a.target.padEnd(22)} ${a.status.padEnd(13)} ${a.reason ? a.reason.split("\n")[0].slice(0, 150) : ""}`);
  for (const s of rep?.skipped || []) lines.push(`  ${s.target.padEnd(22)} ${"skipped".padEnd(13)} ${s.reason}`);
  if (rep?.selected) lines.push(`selected: ${rep.selected.target} — recipe at ${join(r.dir, "recipe", r.record.name)}`);
  lines.push(`report: ${join(r.dir, "report.md")}`);
  return lines.join("\n");
}

async function cmdAdd(a) {
  const ref = a._[1];
  if (!ref) die("usage: add <ref> [options]", 2);
  if (!(await dockerAvailable())) die("Docker is required: builds and reference runs execute in the builder image");
  let tests = [], fixturesDir = process.cwd();
  if (a.tests) {
    const p = resolve(a.tests);
    if (!existsSync(p)) die(`tests file not found: ${p}`);
    const doc = JSON.parse(readFileSync(p, "utf8"));
    tests = Array.isArray(doc) ? doc : doc.tests || [];
    fixturesDir = dirname(p);
  }
  (a.test || []).forEach((cmd, i) => tests.push({ id: `cli-${i + 1}`, argv: cmd.trim().split(/\s+/) }));
  const opts = {
    tests, fixturesDir,
    bin: a.bin, goPackage: a.pkg, name: a.name, policy: a.policy, image: a.image, select: a.select,
    targets: a.targets ? a.targets.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    topics: a.topics ? a.topics.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    features: a.features, noDefaultFeatures: !!a["no-default-features"], cargoPackage: a["cargo-package"],
    force: !!a.force, verbose: !!a.verbose, allTargets: !!a["all-targets"],
    forceEngines: a["force-engine"] ? a["force-engine"].split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    log: (l) => console.error(`[import] ${l}`),
  };
  const r = await runImport(ref, opts);
  // Keep the request so `retry` can repeat it exactly (tests file path made absolute).
  const { _, ...flags } = a;
  if (flags.tests) flags.tests = resolve(flags.tests);
  writeFileSync(join(r.dir, "request.json"), JSON.stringify({ ref, args: flags }, null, 2) + "\n");
  console.log(summary(r));
  if (a.write) {
    if (r.record.status !== "awaiting-review") die("nothing qualified — no recipe written");
    console.log(`wrote ${writeRecipe(r, { force: !!a.force })}`);
  }
  // Exit code reflects the outcome so scripts can branch: 0 qualified, 3 incompatible, 4 failed.
  process.exit(r.record.status === "awaiting-review" ? 0 : r.record.status === "incompatible" ? 3 : 4);
}

// Feasibility only: resolve, gather static evidence, print a verdict per engine.
// No container, no Docker. Exit 0 if some engine is viable, 3 if none is.
async function cmdTriage(a) {
  const ref = a._[1];
  if (!ref) die("usage: triage <ref>", 2);
  const resolved = await resolveSource(parseRef(ref), { githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const lock = JSON.parse(readFileSync(join(CATALOG_ROOT, "tools", "nano-runtime.lock.json"), "utf8"));
  const evidence = await gatherEvidence(resolved, { githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const t = triage({ resolved, evidence, profiles: profilesFor(lock) });
  const { viable } = orderEngines(t);
  if (a.json) { console.log(JSON.stringify({ app: resolved.name, version: resolved.version, ...t, order: viable.map((e) => e.engine) }, null, 2)); }
  else {
    console.log(`${resolved.name} ${resolved.version} (${resolved.ecosystem}) — ${evidence.packages.length} package(s) examined${evidence.complete ? "" : ", evidence incomplete"}`);
    for (const e of t.engines) {
      console.log(`  ${e.engine.padEnd(10)} ${e.verdict.toUpperCase()}`);
      for (const r of e.reasons) console.log(`      ${r.detail}`);
      for (const u of e.unblockedBy) console.log(`      would change with: ${u.detail}`);
    }
    for (const n of t.notes) console.log(`  note: ${n}`);
    console.log(viable.length ? `build order: ${viable.map((e) => e.engine).join(" → ")} (stops at the first that qualifies)` : "no viable engine: nothing would be built");
  }
  process.exit(viable.length ? 0 : 3);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!cmd || a.help) { usage(); process.exit(cmd ? 0 : 2); }
  switch (cmd) {
    case "triage": return cmdTriage(a);
    case "add": return cmdAdd(a);
    case "list": {
      const { imports } = factoryPaths();
      if (!existsSync(imports)) return;
      for (const d of readdirSync(imports).sort()) {
        const p = join(imports, d, "import.json");
        if (!existsSync(p)) continue;
        const r = JSON.parse(readFileSync(p, "utf8"));
        console.log(`${r.id}  ${r.status.padEnd(16)} ${r.name} ${r.version}  ${r.source}`);
      }
      return;
    }
    case "status": {
      const r = findImport(a._[1] || die("usage: status <id>", 2));
      const rep = existsSync(join(r.dir, "report.json")) ? JSON.parse(readFileSync(join(r.dir, "report.json"), "utf8")) : null;
      console.log(summary({ ...r, report: rep }));
      for (const at of r.record.attempts) console.log(`  attempt ${at.id}  ${at.kind}${at.target ? ` ${at.target}` : ""}  ${at.status}${at.failure ? ` (${at.failure.class})` : ""}  ${at.durationMs ? Math.round(at.durationMs / 1000) + "s" : ""}`);
      return;
    }
    case "explain": {
      const r = findImport(a._[1] || die("usage: explain <id>", 2));
      const p = join(r.dir, "report.md");
      if (!existsSync(p)) die("no report yet");
      process.stdout.write(readFileSync(p, "utf8"));
      return;
    }
    case "logs": {
      const r = findImport(a._[1] || die("usage: logs <id> [attempt]", 2));
      const store = new FsStore(factoryPaths().store);
      const want = a._[2];
      for (const at of r.record.attempts) {
        if (want && !at.id.includes(want) && at.target !== want && at.kind !== want) continue;
        if (!at.logKey || !(await store.has(at.logKey))) continue;
        console.log(`===== ${at.id} (${at.kind}${at.target ? ` ${at.target}` : ""}) — ${at.status} =====`);
        process.stdout.write(await store.getText(at.logKey));
      }
      return;
    }
    case "retry": {
      const r = findImport(a._[1] || die("usage: retry <id>", 2));
      const saved = join(r.dir, "request.json");
      if (!existsSync(saved)) die("this import has no saved request — run `add` again with --force");
      const req = JSON.parse(readFileSync(saved, "utf8"));
      return cmdAdd({ ...req.args, _: ["add", req.ref], force: true });
    }
    case "browser-gate": {
      // G7: signed install through the SDK and run in headless Chromium.
      const { gateImport } = await import("./node/browser-gate.mjs");
      const r = findImport(a._[1] || die("usage: browser-gate <id> [--channel chrome]", 2));
      const { g7 } = await gateImport(r.record.id, { channel: a.channel });
      console.log(`G7 ${g7.status.toUpperCase()}  ${r.record.name} ${r.record.version}: ${g7.detail}`);
      process.exit(g7.status === "fail" ? 1 : 0);
    }
    case "write": {
      const r = findImport(a._[1] || die("usage: write <id> [--force]", 2));
      console.log(`wrote ${writeRecipe(r, { force: !!a.force })}`);
      return;
    }
    default:
      die(`unknown command ${cmd}`, 2);
  }
}

main().catch((e) => {
  // Classified, operator-facing errors carry a code; anything else is a bug and shows its stack.
  if (e && e.code) die(`${e.code}: ${e.message}`);
  console.error(e);
  process.exit(1);
});

export { CATALOG_ROOT };
