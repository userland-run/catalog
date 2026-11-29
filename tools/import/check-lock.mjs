#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Check that a recipe's build.lock.json and build.sh agree (ADR-0014): the
// lock's buildKey recomputes from its build inputs, every locked input appears
// in build.sh, and build.sh pins nothing the lock does not know. A recipe
// without a build.lock.json (hand-written) is skipped.
//
// Usage: node tools/import/check-lock.mjs <recipe-name-or-dir>...   (no args: all recipes)
// Exit 1 if any locked recipe is inconsistent.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLock } from "./core/lock.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const dirs = (args.length ? args : readdirSync(join(ROOT, "recipes")))
  .map((a) => (existsSync(join(a, "recipe.toml")) ? resolve(a) : join(ROOT, "recipes", a)));

let bad = 0, checked = 0;
for (const dir of dirs) {
  const lockPath = join(dir, "build.lock.json");
  if (!existsSync(lockPath)) continue;
  checked++;
  let problems;
  try {
    problems = await checkLock(JSON.parse(readFileSync(lockPath, "utf8")), readFileSync(join(dir, "build.sh"), "utf8"));
  } catch (e) { problems = [`unreadable lock or build.sh: ${e.message}`]; }
  if (problems.length) {
    bad++;
    console.error(`LOCK MISMATCH: ${dir}`);
    for (const p of problems) console.error(`  - ${p}`);
  } else console.log(`ok: ${dir}`);
}
console.log(`${checked} locked recipe(s) checked, ${bad} inconsistent`);
process.exit(bad ? 1 : 0);
