#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Scaffold a new single-binary catalog recipe (recipe.toml + build.sh +
// test/run.json) from a one-line spec, using the validated riscv64gc-musl build
// templates. Cuts the per-recipe cost to minutes; the golden is filled in later
// by `capture-golden.mjs` after the first local build.
//
// Usage:
//   node tools/new-recipe.mjs <name> --lang rust|go|c --src <git#rev | path>
//        [--bin <binary>] [--test '<cmd...>'] [--pkg <go-main-pkg>]
//        [--version X.Y.Z] [--topics Data,Text] [--caveats net,big]
//
// Examples:
//   node tools/new-recipe.mjs fd  --lang rust --src https://github.com/sharkdp/fd#v10.2.0 --bin fd --test 'fd --version'
//   node tools/new-recipe.mjs yq  --lang go   --src https://github.com/mikefarah/yq#v4.44.3 --test 'yq --version'
//   node tools/new-recipe.mjs jq  --lang c    --src https://github.com/jqlang/jq#jq-1.7.1   --test 'jq --version'

import { mkdirSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { LEGACY_RUST, LEGACY_GO, LEGACY_C, legacyPinLine, legacyRecipeToml, legacyRunJson } from "./import/core/templates.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) a[t.slice(2)] = argv[++i];
    else a._.push(t);
  }
  return a;
}

function splitSrc(src) {
  // "https://github.com/u/r#v1.2.3" -> { git, rev }; a bare path -> { path }.
  if (/^https?:\/\/|^git@/.test(src)) {
    const [git, rev] = src.split("#");
    return { git, rev: rev || "main" };
  }
  return { path: src };
}

// Resolve the commit a tag/branch points at (peeled), so the scaffolded build.sh
// pins it via clone_pinned. Offline / unknown ref → "" and the build fails closed
// ("expected a 40-hex commit sha") until SHA is filled in.
function resolveSha(repo, rev) {
  try {
    const out = execFileSync("git", ["ls-remote", repo, `refs/tags/${rev}`, `refs/tags/${rev}^{}`, `refs/heads/${rev}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000 });
    const rows = out.trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
    const peeled = rows.find(([, ref]) => ref.endsWith("^{}"));
    return (peeled || rows[0] || [""])[0];
  } catch { return ""; }
}

const PIN = (repo, rev) => {
  const sha = resolveSha(repo, rev);
  if (!sha) console.error(`warning: could not resolve ${repo}@${rev} — set SHA in build.sh (git ls-remote ${repo} "refs/tags/${rev}^{}")`);
  return legacyPinLine(rev, sha);
};

// The templates live in tools/import/core/templates.mjs, shared with the import
// factory (tools/import/cli.mjs), which generates fully pinned recipes for
// every kind from a `github:` / `cargo:` / `go:` reference.
const RUST = (repo, rev, bin, pkg, features) => LEGACY_RUST(repo, rev, bin, pkg, features, PIN(repo, rev));
const GO = (repo, rev, bin, pkg) => LEGACY_GO(repo, rev, bin, pkg, PIN(repo, rev));
const C = LEGACY_C;
const recipeToml = legacyRecipeToml;
const runJson = legacyRunJson;

function main() {
  const a = parseArgs(process.argv.slice(2));
  const name = a._[0];
  const lang = a.lang;
  if (!name || !lang || !a.src) {
    console.error("usage: new-recipe.mjs <name> --lang rust|go|c --src <git#rev|path> [--bin b] [--test 'cmd'] [--pkg .] [--version X] [--topics A,B] [--caveats net,big]");
    process.exit(2);
  }
  const bin = a.bin || name;
  const src = splitSrc(a.src);
  const version = a.version || (src.rev || "0.0.0").replace(/^[a-z]+-/, "").replace(/^v/, "");
  const topics = (a.topics || "").split(",").map((s) => s.trim()).filter(Boolean);
  const caveats = (a.caveats || "").split(",").map((s) => s.trim()).filter(Boolean);
  const testCmd = (a.test || `${bin} --version`).split(/\s+/);

  const dir = resolve(ROOT, "recipes", name);
  if (existsSync(dir)) { console.error(`recipe already exists: recipes/${name}`); process.exit(1); }
  mkdirSync(resolve(dir, "test"), { recursive: true });

  const build =
    lang === "rust" ? RUST(src.git, src.rev, bin, a.pkg, a.features) :
    lang === "go"   ? GO(src.git, src.rev, bin, a.pkg || ".") :
    lang === "c"    ? C(src, bin) :
    (() => { console.error(`unknown --lang ${lang} (rust|go|c)`); process.exit(2); })();

  writeFileSync(resolve(dir, "recipe.toml"), recipeToml({ name, version, lang, src, bin, topics, caveats }));
  writeFileSync(resolve(dir, "build.sh"), build);
  chmodSync(resolve(dir, "build.sh"), 0o755);
  writeFileSync(resolve(dir, "test/run.json"), runJson(testCmd));

  console.error(`scaffolded recipes/${name} (${lang}, bin=${bin}, v${version})`);
  console.error(`next: bash recipes/${name}/build.sh  &&  node tools/capture-golden.mjs ${name}`);
  if (lang === "c") console.error(`note: C recipes need the build command filled in (see the TODO in build.sh)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
