#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Retro-prediction check for the feasibility triage (ADR-0018): run the triage
// on every app whose real outcome is recorded (specs/factory/results/) and
// compare. Needs network (crates.io, the Go module proxy, GitHub); runs no
// container. Two kinds of check:
//   - a recorded build/run failure must be ruled out (blocked/impossible)
//   - an engine an app qualified on must NOT be ruled out (no false negatives)
//
//   node tools/import/triage-retro.mjs            all cases
//   node tools/import/triage-retro.mjs --no-rules static analysis only (are failures found without the knowledge base?)

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRef } from "./core/ref.mjs";
import { resolve as resolveSource } from "./core/resolve.mjs";
import { triage } from "./core/triage/index.mjs";
import { gatherEvidence } from "./core/triage/evidence.mjs";
import "./core/triage/extractors.mjs";
import { profilesFor } from "./engines/profiles.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = new Set(["blocked", "impossible"]);

// [ref, { engine: "out" | "in" }, source of the recorded outcome]
//   out — a recorded failure on that engine: the triage must rule it out
//   in  — the app qualified (or ships) on that engine: it must stay viable
const CASES = [
  ["go:github.com/tomnomnom/gron@v0.7.1", { wasm: "out", riscv: "out" }, "build failed: fatih/color has no wasip1 code"],
  ["go:github.com/TomWright/dasel/v3/cmd/dasel@v3.11.1", { wasm: "out", riscv: "out" }, "build failed: atotto/clipboard"],
  ["go:github.com/homeport/dyff/cmd/dyff@v1.12.0", { wasm: "out", riscv: "out" }, "build failed: mitchellh/go-ps"],
  ["go:github.com/johnkerl/miller/v6/cmd/mlr@v6.19.0", { wasm: "out", riscv: "out" }, "build failed: wasm function size"],
  ["go:github.com/itchyny/gojq/cmd/gojq@v0.12.19", { wasm: "in", riscv: "out" }, "qualified on wasm"],
  ["go:github.com/benhoyt/goawk@v1.31.0", { wasm: "in", riscv: "out" }, "qualified on wasm"],
  ["go:mvdan.cc/sh/v3/cmd/shfmt@v3.13.1", { wasm: "in", riscv: "out" }, "qualified on wasm"],
  ["go:github.com/mikefarah/yq/v4@v4.53.3", { wasm: "in", riscv: "out" }, "qualified on wasm"],
  ["go:github.com/tidwall/jj/cmd/jj@v1.9.2", { wasm: "in", riscv: "out" }, "qualified on wasm"],
  ["github:BurntSushi/ripgrep@14.1.1", { wasm: "in", riscv: "out" }, "qualified on wasm; RISC-V build failed: jemalloc"],
  ["cargo:jsonxf@1.1.1", { wasm: "in", riscv: "in" }, "qualified on both"],
  ["cargo:zet@2.1.0", { wasm: "in", riscv: "in" }, "qualified on both"],
  ["cargo:shellharden@4.3.2", { wasm: "in", riscv: "in" }, "qualified on both"],
  ["cargo:typos-cli@1.52.2", { wasm: "in", riscv: "in" }, "qualified on both"],
  ["cargo:fd-find@10.2.0", { riscv: "in" }, "catalog ships fd on RISC-V"],
  ["cargo:sd@1.0.0", { wasm: "out", riscv: "out" }, "G3 failed on both"],
  ["cargo:fend@1.5.8", { wasm: "out", riscv: "out" }, "build failed on wasm; panics on RISC-V"],
];

const noRules = process.argv.includes("--no-rules");
const lock = JSON.parse(readFileSync(join(ROOT, "tools", "nano-runtime.lock.json"), "utf8"));
const profiles = profilesFor(lock);
let bad = 0, checks = 0;
for (const [ref, expect, why] of CASES) {
  const resolved = await resolveSource(parseRef(ref), { githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const evidence = await gatherEvidence(resolved, { githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const t = triage({ resolved, evidence, profiles, ...(noRules ? { rules: [] } : {}) });
  const line = [];
  // A static analysis that aborted is a failure of this check, even if a rule
  // happens to give the right verdict.
  const stopped = evidence.notes.find((n) => /static analysis stopped/.test(n));
  if (stopped) { checks++; bad++; line.push(`ANALYSIS FAILED: ${stopped}`); }
  for (const [engine, want] of Object.entries(expect)) {
    const v = t.engines.find((e) => e.engine === engine)?.verdict;
    const ok = want === "out" ? OUT.has(v) : !OUT.has(v);
    if (noRules && want === "out" && !ok) { line.push(`${engine}=${v} (not found without rules)`); continue; }
    checks++;
    if (!ok) bad++;
    line.push(`${engine}=${v}${ok ? "" : ` ✗ expected ${want === "out" ? "ruled out" : "viable"}`}`);
  }
  console.log(`${ref.padEnd(52)} ${line.join("  ")}   (${why})`);
}
console.log(`\n${checks - bad}/${checks} checks agree with recorded outcomes${noRules ? " (knowledge rules disabled)" : ""}`);
process.exit(bad ? 1 : 0);
