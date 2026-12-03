// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Build lock and content-addressed keys (ADR-0014).
//
//   importKey         identity of a request: normalized source + resolved
//                     version + target set + policy revision. Two submissions
//                     with the same key are the same job.
//   buildKey          sha256 over the canonical build inputs of one attempt.
//   qualificationKey  sha256 over artifact digest + runtime digest + tests
//                     digest + policy + harness revision. A verdict is valid
//                     for exactly this combination; a new nano release changes
//                     it without changing any buildKey.
//
// A hash proves byte identity, not trustworthiness. Portable: no node: imports.

import { canonicalize, hashCanonical, isSha256, sha256Hex } from "./canonical.mjs";
import { policyTag } from "./policy.mjs";

export const LOCK_SCHEMA = 1;
// Bumped when the qualifier's behaviour changes in a way that invalidates
// earlier verdicts (new gate, stricter check, different harness semantics).
export const HARNESS_REVISION = 1;

export async function importKey({ requested, resolved, targets, policy, testsDigest: td = null, options = null, knowledge = null }) {
  return hashCanonical({
    // The tests and build options are part of the request: asking for the same
    // source with different tests or a different binary is a different job.
    tests: td,
    options,
    // Engine profiles + knowledge rules the triage used (triage/knowledgeDigest):
    // a changed rule re-triages instead of reusing an earlier answer.
    ...(knowledge ? { knowledge } : {}),
    requested,
    version: resolved.version,
    source: immutableSource(resolved.source),
    targets: [...targets].sort(),
    policy: policyTag(policy),
  });
}

/** The immutable part of a source: what is actually fetched and how it is verified. */
export function immutableSource(s) {
  switch (s.kind) {
    case "git": return { kind: "git", repo: s.repo, commit: s.commit };
    case "crate": return { kind: "crate", url: s.url, sha256: s.sha256 };
    case "gomod": return { kind: "gomod", url: s.url, sha256: s.sha256 };
    case "prebuilt": return { kind: "prebuilt", url: s.url, sha256: s.sha256 };
    default: throw new Error(`lock: unknown source kind ${s.kind}`);
  }
}

/** Canonical build inputs of an attempt — everything that can change the output bytes. */
export function buildInputs({ attempt, toolchain, policy, patches = [] }) {
  return {
    source: immutableSource(attempt.source),
    strategy: attempt.strategy,
    target: attempt.target,
    bin: attempt.bin,
    ...(attempt.pkg ? { pkg: attempt.pkg } : {}),
    ...(attempt.features ? { features: attempt.features } : {}),
    ...(attempt.noDefaultFeatures ? { noDefaultFeatures: true } : {}),
    ...(attempt.goPackage ? { goPackage: attempt.goPackage } : {}),
    toolchain: { id: toolchain.id, digest: toolchain.digest },
    profile: policyTag(policy),
    patches: patches.map((p) => p.sha256).sort(),
    environment: { network: "registries-only", user: "unprivileged" },
  };
}

export const buildKey = (inputs) => hashCanonical(inputs);

/** Digest of the test suite: specs plus the content hash of every fixture. */
export async function testsDigest(tests, fixtureHashes = {}) {
  return hashCanonical(tests.map((t) => ({
    id: t.id, argv: t.argv, cwd: t.cwd ?? null, stdin: t.stdin ?? null, smoke: !!t.smoke, expectFailure: !!t.expectFailure,
    fixtures: (t.fixtures || []).map((f) => ({ to: f.to, sha256: fixtureHashes[f.from] ?? null })),
  })));
}

export async function qualificationKey({ artifactSha256, runtimeDigest, testsDigest: td, policy }) {
  if (!isSha256(artifactSha256)) throw new Error("qualificationKey: artifact sha256 required");
  if (!isSha256(runtimeDigest)) throw new Error("qualificationKey: runtime digest required");
  return hashCanonical({ artifact: artifactSha256, runtime: runtimeDigest, tests: td, policy: policyTag(policy), harness: HARNESS_REVISION });
}

/**
 * Assemble build.lock.json. `requested` is the mutable reference as submitted;
 * everything under `resolved` and `build` is immutable.
 */
export async function makeLock({ name, version, requested, resolved, attempt, toolchain, policy, runtime, tests, fixtureHashes, artifact, reference }) {
  const inputs = buildInputs({ attempt, toolchain, policy });
  const td = await testsDigest(tests, fixtureHashes);
  const lock = {
    schema: LOCK_SCHEMA,
    name,
    version,
    requested,
    resolved: {
      source: attempt.source.kind === "prebuilt" ? { ...attempt.source, upstream: resolved.source } : resolved.source,
      license: resolved.license,
      repository: resolved.repository,
    },
    build: { ...inputs, toolchain },
    buildKey: await buildKey(inputs),
    artifact: { sha256: artifact.sha256, size: artifact.size, kind: attempt.kind, abi: attempt.abi },
    qualification: {
      runtime: { nano: runtime.version, digest: runtime.digest },
      policy: policyTag(policy),
      harness: HARNESS_REVISION,
      testsDigest: td,
      reference: reference || null,
      qualificationKey: await qualificationKey({ artifactSha256: artifact.sha256, runtimeDigest: runtime.digest, testsDigest: td, policy }),
    },
  };
  return lock;
}

export const serializeLock = (lock) => JSON.stringify(JSON.parse(canonicalize(lock)), null, 2) + "\n";

/**
 * Check a lock against its recipe's build.sh: the lock's buildKey must
 * recompute, and every immutable input must appear verbatim in the script.
 * Returns a list of problems (empty = consistent).
 */
export async function checkLock(lock, buildSh) {
  const problems = [];
  if (lock.schema !== LOCK_SCHEMA) problems.push(`unsupported lock schema ${lock.schema}`);
  const { toolchain, ...rest } = lock.build || {};
  const inputs = { ...rest, toolchain: { id: toolchain?.id, digest: toolchain?.digest } };
  const key = await buildKey(inputs);
  if (key !== lock.buildKey) problems.push(`buildKey does not match the build inputs (recomputed ${key})`);
  const src = lock.build?.source || {};
  const mustAppear = [];
  if (src.kind === "git") mustAppear.push(["commit", src.commit], ["repository", src.repo]);
  else mustAppear.push(["sha256", src.sha256], ["url", src.url]);
  for (const [what, v] of mustAppear) {
    if (!v || !buildSh.includes(v)) problems.push(`build.sh does not contain the locked ${what} (${v})`);
  }
  // Any other 40/64-hex pin in build.sh that the lock does not know is drift.
  const known = new Set([src.commit, src.sha256].filter(Boolean));
  for (const m of buildSh.matchAll(/\b[0-9a-f]{64}\b|\b[0-9a-f]{40}\b/g)) {
    if (!known.has(m[0])) problems.push(`build.sh pins ${m[0]}, which is not in the lock`);
  }
  return problems;
}

/** Digest identifying a runtime release (same value as node/runtime.mjs `runtimeDigest`). */
export async function runtimeDigestOf(release) {
  return sha256Hex(Object.keys(release.assets).sort().map((n) => `${n}:${release.assets[n]}`).join("\n"));
}
