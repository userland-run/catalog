#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Fails when the engine profiles do not cover the pinned runtimes, so bumping a
// pin (nano-runtime.lock.json, or the SDK in package-lock.json) forces a review
// of what each engine can do. Run by `npm test` and usable on its own.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { profilesFor, ENGINES_BY_ECOSYSTEM } from "./profiles.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function checkProfiles(root = ROOT) {
  const problems = [];
  const lock = JSON.parse(readFileSync(join(root, "tools", "nano-runtime.lock.json"), "utf8"));
  const pkgLock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const sdk = pkgLock.packages?.["node_modules/@userland-run/nano-sdk"]?.version;
  if (lock.sdk !== sdk) problems.push(`nano-runtime.lock.json sdk ${lock.sdk} != installed @userland-run/nano-sdk ${sdk}`);
  const have = profilesFor(lock);
  const needed = new Set(Object.values(ENGINES_BY_ECOSYSTEM).flat());
  for (const e of needed) if (!have[e]) problems.push(`no ${e} engine profile for the pinned runtime (elf ${lock.elf}, wasm ${lock.wasm}, sdk ${lock.sdk}, nodeElf ${lock.nodeElf}) — add one to tools/import/engines/profiles.mjs`);
  for (const p of Object.values(have)) {
    for (const [cap, v] of Object.entries(p.caps || {})) {
      if (!["ok", "limited", "missing"].includes(v.status)) problems.push(`${p.engine}@${p.version} ${cap}: bad status ${v.status}`);
      if (!["measured", "source", "policy"].includes(v.basis)) problems.push(`${p.engine}@${p.version} ${cap}: bad basis ${v.basis}`);
      if (!v.detail) problems.push(`${p.engine}@${p.version} ${cap}: no detail`);
    }
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = checkProfiles();
  for (const p of problems) console.error(`engine profiles: ${p}`);
  if (problems.length) process.exit(1);
  console.log("engine profiles cover the pinned runtimes");
}
