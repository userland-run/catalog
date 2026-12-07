// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// tools/publish.mjs end to end, offline: a fake registry (--fake-registry) stands
// in for npm. Starts from a cumulative 0.0.x generation (as published up to
// generation 12) and publishes delta generations on top: each nano-cas version
// holds only its own blobs, and the signed index's `locations` says where every
// app lives. Also: a half-finished earlier run, and the fail-closed checks.

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeManifest, loadPublicKeyRaw, sha256hex, verifyManifest } from "../lib/manifest.mjs";

const PUBLISH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "publish.mjs");

export default async function (ok) {
  const tmp = mkdtempSync(join(tmpdir(), "catalog-publish-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const signingKey = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    const pubRaw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
    const pub = loadPublicKeyRaw(pubRaw);

    // An app: one chunk + its signed manifest.
    const app = (name, version, topics = []) => {
      const chunk = Buffer.from(`${name}@${version} bytes`);
      const chunkSha = sha256hex(chunk);
      const { bytes } = finalizeManifest(
        { name, version, kind: "elf-app", files: [{ path: `/usr/bin/${name}`, chunks: [chunkSha] }], size: chunk.length },
        privateKey,
      );
      const manifestSha = sha256hex(bytes);
      return { record: { name, version, manifestSha, kind: "elf-app", topics }, blobs: { [chunkSha]: chunk, [manifestSha]: bytes }, chunkSha, manifestSha };
    };
    const writeBlobs = (dir, blobs) => {
      mkdirSync(dir, { recursive: true });
      for (const [sha, bytes] of Object.entries(blobs)) writeFileSync(join(dir, sha), bytes);
    };
    const signedIndex = (core) => finalizeManifest(core, privateKey).manifest;
    const newRegistry = (name) => {
      const reg = join(tmp, name);
      mkdirSync(reg, { recursive: true });
      writeFileSync(join(reg, "catalog.pub"), pubRaw + "\n");
      return reg;
    };
    // A legacy cumulative generation: every blob in one nano-cas@0.0.<gen>.
    const legacyGeneration = (reg, gen, apps) => {
      const { bytes: bundle } = finalizeManifest({ name: "text", kind: "bundle", topic: "Text", generation: gen, apps: apps.map((a) => `${a.record.name}@${a.record.version}`) }, privateKey);
      const bundleSha = sha256hex(bundle);
      writeBlobs(join(reg, "nano-cas", `0.0.${gen}`, "cas"), Object.assign({ [bundleSha]: bundle }, ...apps.map((a) => a.blobs)));
      const index = signedIndex({
        generation: gen, nano_min_version: "0.3.0",
        apps: Object.fromEntries(apps.map((a) => [`${a.record.name}@${a.record.version}`, a.manifestSha])),
        bundles: { text: bundleSha },
      });
      mkdirSync(join(reg, "nano-catalog", `0.0.${gen}`), { recursive: true });
      writeFileSync(join(reg, "nano-catalog", `0.0.${gen}`, "index.json"), JSON.stringify(index, null, 2));
    };
    // Run publish.mjs on a dist holding `apps` (as package.mjs would leave it).
    let runs = 0;
    const publish = (reg, apps) => {
      const dist = join(tmp, `dist${runs++}`);
      writeBlobs(join(dist, "cas"), Object.assign({}, ...apps.map((a) => a.blobs)));
      writeFileSync(join(dist, "manifests.json"), JSON.stringify(apps.map((a) => a.record)));
      const r = spawnSync(process.execPath, [PUBLISH, dist, "--fake-registry", reg], {
        encoding: "utf8",
        env: { ...process.env, CATALOG_SIGNING_KEY: signingKey, NODE_AUTH_TOKEN: "", CATALOG_PUBLISH: "", NANO_VERSION: "1.0.0-rc.5" },
      });
      return { status: r.status, stderr: r.stderr };
    };
    const readIndex = (reg, v) => JSON.parse(readFileSync(join(reg, "nano-catalog", v, "index.json"), "utf8"));
    const casBlobs = (reg, v) => new Set(readdirSync(join(reg, "nano-cas", v, "cas")));

    // --- cumulative 0.0.5 → delta 1.0.6 → delta 1.0.7 ---
    const reg = newRegistry("reg");
    const a1 = app("a", "1.0.0", ["Text"]);
    legacyGeneration(reg, 5, [a1]);

    const b1 = app("b", "1.0.0", ["Text"]);
    let r = publish(reg, [b1]);
    ok(r.status === 0, `publish: delta on top of a cumulative generation succeeds (${r.stderr.trim().split("\n").pop()})`);
    const i6 = readIndex(reg, "1.0.6");
    ok(verifyManifest(i6, pub).ok, "publish: delta index is signed (locations covered)");
    ok(i6.generation === 6, "publish: generation continues from the 0.0.x line (5 → 6)");
    ok(i6.locations["a@1.0.0"] === "0.0.5" && i6.locations["b@1.0.0"] === "1.0.6", "publish: locations — carried app at 0.0.5, new app at 1.0.6");
    const c6 = casBlobs(reg, "1.0.6");
    ok(c6.has(b1.manifestSha) && c6.has(b1.chunkSha), "publish: the delta package holds the new app's manifest + chunks");
    ok(!c6.has(a1.manifestSha) && !c6.has(a1.chunkSha), "publish: the delta package does not carry earlier apps' blobs forward");
    ok(c6.has(i6.bundles.text), "publish: the regenerated bundle lives at the index's own version");
    const bundle6 = JSON.parse(readFileSync(join(reg, "nano-cas", "1.0.6", "cas", i6.bundles.text), "utf8"));
    ok(verifyManifest(bundle6, pub).ok && bundle6.generation === 6 && bundle6.apps.join() === "a@1.0.0,b@1.0.0", "publish: bundle keeps prior members and adds the new one");

    const c1 = app("c", "1.0.0");
    const a2 = app("a", "2.0.0", ["Text"]);
    r = publish(reg, [c1, a2]);
    ok(r.status === 0, "publish: a second delta succeeds");
    const i7 = readIndex(reg, "1.0.7");
    ok(i7.generation === 7 && verifyManifest(i7, pub).ok, "publish: second delta index is generation 7 and signed");
    ok(i7.locations["a@1.0.0"] === "0.0.5" && i7.locations["b@1.0.0"] === "1.0.6"
      && i7.locations["c@1.0.0"] === "1.0.7" && i7.locations["a@2.0.0"] === "1.0.7", "publish: locations carry forward across deltas");
    const c7 = casBlobs(reg, "1.0.7");
    ok(!c7.has(b1.manifestSha) && c7.has(c1.manifestSha) && c7.has(a2.chunkSha), "publish: each delta holds only its own apps");
    ok(Object.keys(i7.apps).length === 4 && i7.apps["a@2.0.0"] === a2.manifestSha, "publish: the index lists every app version");

    // --- half-finished earlier run: nano-cas@1.0.8 without an index ---
    mkdirSync(join(reg, "nano-cas", "1.0.8", "cas"), { recursive: true });
    r = publish(reg, [app("d", "1.0.0")]);
    ok(r.status === 0 && existsSync(join(reg, "nano-catalog", "1.0.9", "index.json")), "publish: skips a generation taken by a half-finished run (→ 1.0.9)");
    ok(readIndex(reg, "1.0.9").locations["c@1.0.0"] === "1.0.7", "publish: builds on the last complete index (1.0.7), not the orphan cas");

    // --- fail closed ---
    // A signed index whose location points past its own generation.
    const bad = newRegistry("bad-location");
    legacyGeneration(bad, 5, [a1]);
    mkdirSync(join(bad, "nano-catalog", "1.0.6"), { recursive: true });
    mkdirSync(join(bad, "nano-cas", "1.0.6", "cas"), { recursive: true });
    writeFileSync(join(bad, "nano-catalog", "1.0.6", "index.json"), JSON.stringify(signedIndex({
      generation: 6, nano_min_version: "0.3.0", apps: { "a@1.0.0": a1.manifestSha }, locations: { "a@1.0.0": "1.0.9" },
    })));
    r = publish(bad, [app("e", "1.0.0")]);
    ok(r.status !== 0 && /has no valid location/.test(r.stderr), "publish: refuses a previous index with a location newer than its generation");
    ok(!existsSync(join(bad, "nano-catalog", "1.0.7")), "publish: nothing published after a refused location");

    // A previous index whose locations were edited after signing.
    const tampered = newRegistry("tampered");
    legacyGeneration(tampered, 5, [a1]);
    const ti = signedIndex({ generation: 6, nano_min_version: "0.3.0", apps: { "a@1.0.0": a1.manifestSha }, locations: { "a@1.0.0": "0.0.5" } });
    ti.locations["a@1.0.0"] = "0.0.4";
    mkdirSync(join(tampered, "nano-catalog", "1.0.6"), { recursive: true });
    writeFileSync(join(tampered, "nano-catalog", "1.0.6", "index.json"), JSON.stringify(ti));
    r = publish(tampered, [app("f", "1.0.0")]);
    ok(r.status !== 0 && /failed verification/.test(r.stderr), "publish: refuses a previous index whose locations were tampered with");

    // A new app whose chunk is missing from dist/cas.
    const holes = newRegistry("holes");
    const g1 = app("g", "1.0.0");
    delete g1.blobs[g1.chunkSha];
    r = publish(holes, [g1]);
    ok(r.status !== 0 && /missing from/.test(r.stderr), "publish: refuses a new app with a missing chunk");
    ok(!existsSync(join(holes, "nano-catalog")), "publish: a first generation with holes publishes nothing");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
