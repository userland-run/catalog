// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Qualify attempt, as run by the qualifier image under the control plane. It
// is given hashes and specifications, fetches the candidate and the fixtures
// from the store itself, verifies them, and runs the same qualifyAttempt() the
// local CLI uses. The builder never takes part.
//
// Request (kind "qualify"):
//   { attemptId, fencing, name, bin, artifactSha256, attempt, resolved,
//     tests: [{…, fixtures: [{from, to, sha256}]}], reference: {id: result},
//     policyId, toolchain: {id, digest, versions}, referenceInfo }

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPolicy } from "../core/policy.mjs";
import { makeLock } from "../core/lock.mjs";
import { loadRuntimeLock, runtimeDigest } from "./runtime.mjs";
import { qualifyAttempt } from "./qualify.mjs";

export async function runQualify(req, store, { workRoot = process.env.FACTORY_WORK || "/work" } = {}) {
  const started = Date.now();
  const work = join(workRoot, req.attemptId);
  rmSync(work, { recursive: true, force: true });
  const fixturesDir = join(work, "fixtures");
  mkdirSync(fixturesDir, { recursive: true });
  const base = { schema: req.schema, attemptId: req.attemptId, fencing: req.fencing, kind: "qualify" };
  const finish = async (fields) => {
    const result = { ...base, ...fields, durationMs: Date.now() - started };
    await store.putJson(`attempts/${req.attemptId}/result.json`, result);
    rmSync(work, { recursive: true, force: true });
    return result;
  };
  try {
    const policy = getPolicy(req.policyId);
    // The pinned runtime is baked into the image at build time (hash-verified
    // then); FACTORY_RUNTIME_DIR holds the staged conformance set.
    const dir = process.env.FACTORY_RUNTIME_DIR || "/opt/runtime";
    const rlock = loadRuntimeLock();
    const release = rlock.releases[rlock.elf];
    const runtime = {
      version: rlock.elf, digest: runtimeDigest(release), release: rlock.releases[rlock.wasm], wasmDir: dir,
      files: { "nano.min.wasm": join(dir, "nano.min.wasm"), "nano.trace.wasm": join(dir, "nano.trace.wasm") },
      syscallsDoc: JSON.parse(readFileSync(join(dir, "nano-syscalls.json"), "utf8")),
    };
    const artifactPath = join(work, "candidate");
    const bytes = await store.getCas("candidates", req.artifactSha256);   // verifies the hash
    writeFileSync(artifactPath, bytes);
    const fixtureHashes = {};
    for (const t of req.tests) for (const f of t.fixtures || []) {
      const dest = join(fixturesDir, f.from);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, await store.getCas("fixtures", f.sha256));
      fixtureHashes[f.from] = f.sha256;
    }
    const tests = req.tests.map((t) => ({ ...t, fixtures: (t.fixtures || []).map((f) => ({ from: f.from, to: f.to })) }));
    const lock = await makeLock({
      name: req.name, version: req.resolved.version, requested: req.resolved.requested, resolved: req.resolved, attempt: req.attempt,
      toolchain: req.toolchain, policy, runtime, tests, fixtureHashes,
      artifact: { sha256: req.artifactSha256, size: bytes.length }, reference: req.referenceInfo || null,
    });
    const q = await qualifyAttempt({
      attempt: req.attempt, artifactPath, artifactSha256: req.artifactSha256, tests, fixturesDir,
      reference: req.reference || {}, runtime, policy, resolved: req.resolved, lock, toolchain: req.toolchain,
    });
    return finish({ status: "built", qualification: { ...q, lock, runtime: { version: runtime.version, digest: runtime.digest } } });
  } catch (e) {
    return finish({ status: "failed", failure: { class: "executor", retryable: true, detail: String(e.message || e).slice(0, 300) } });
  }
}
