#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Pinned nano runtime fetcher. Downloads the release assets named in
// tools/nano-runtime.lock.json into a local cache and verifies each one against
// its recorded sha256. A cached file is re-verified on every use, so a corrupted
// or swapped cache entry is never handed to a conformance run.
//
// Library:  ensureRuntime(version, names?) -> { dir, version, files: {name: path}, digest }
// CLI:      node tools/import/node/runtime.mjs [version] [asset...]   (prints the cache dir)
//
// Cache location: $NANO_RUNTIME_CACHE or <catalog>/.nano-runtime/<version>/.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LOCK_PATH = join(ROOT, "tools", "nano-runtime.lock.json");

export function loadRuntimeLock(path = LOCK_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Digest identifying a runtime release: sha256 over the sorted "name:sha256" asset list. */
export function runtimeDigest(release) {
  const lines = Object.keys(release.assets).sort().map((n) => `${n}:${release.assets[n]}`);
  return sha256(Buffer.from(lines.join("\n")));
}

export async function ensureRuntime(version, names, { lock = loadRuntimeLock(), fetchFn = fetch } = {}) {
  const release = lock.releases[version];
  if (!release) throw new Error(`nano runtime ${version} is not in nano-runtime.lock.json`);
  const wanted = names && names.length ? names : Object.keys(release.assets);
  const dir = process.env.NANO_RUNTIME_CACHE
    ? resolve(process.env.NANO_RUNTIME_CACHE, version)
    : join(ROOT, ".nano-runtime", version);
  mkdirSync(dir, { recursive: true });
  const files = {};
  for (const name of wanted) {
    const want = release.assets[name];
    if (!want) throw new Error(`nano runtime ${version} has no pinned asset "${name}"`);
    const dest = join(dir, name);
    if (existsSync(dest) && sha256(readFileSync(dest)) === want) { files[name] = dest; continue; }
    const res = await fetchFn(`${release.base}/${name}`, { redirect: "follow" });
    if (!res.ok) throw new Error(`fetch ${name}@${version}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = sha256(buf);
    if (got !== want) throw new Error(`sha256 mismatch for ${name}@${version}: got ${got}, pinned ${want}`);
    const tmp = `${dest}.tmp-${process.pid}`;
    writeFileSync(tmp, buf);
    renameSync(tmp, dest);
    files[name] = dest;
  }
  return { dir, version, files, digest: runtimeDigest(release) };
}

/**
 * Stage the conformance set into `dest` under the file names the tools and
 * workflows expect:
 *   nano.min.wasm, nano.trace.wasm, nano-syscalls.json   (lock.elf release)
 *   vm-layout.mjs                                        (lock.elf release, nano >= 0.4.0)
 *   nano.wasm (= nano.min.wasm), boa.wasm                 (lock.wasm release)
 */
export async function stageRuntime(dest, { lock = loadRuntimeLock() } = {}) {
  mkdirSync(dest, { recursive: true });
  // From nano 0.4.0 the elf release also pins vm-layout.mjs (read by nano-conformance.mjs).
  const elfNames = ["nano.min.wasm", "nano.trace.wasm", "nano-syscalls.json"];
  if (lock.releases[lock.elf]?.assets?.["vm-layout.mjs"]) elfNames.push("vm-layout.mjs");
  const elf = await ensureRuntime(lock.elf, elfNames, { lock });
  const wasm = await ensureRuntime(lock.wasm, ["nano.min.wasm", "boa.wasm"], { lock });
  const put = (from, name) => copyFileSync(from, join(dest, name));
  put(elf.files["nano.min.wasm"], "nano.min.wasm");
  put(elf.files["nano.trace.wasm"], "nano.trace.wasm");
  put(elf.files["nano-syscalls.json"], "nano-syscalls.json");
  if (elf.files["vm-layout.mjs"]) put(elf.files["vm-layout.mjs"], "vm-layout.mjs");
  put(wasm.files["nano.min.wasm"], "nano.wasm");
  put(wasm.files["boa.wasm"], "boa.wasm");
  return { dest, elf, wasm };
}

// CLI:
//   runtime.mjs [version] [asset...]          print the cache dir for that release
//   runtime.mjs --stage <dir>                 stage the conformance set (see stageRuntime)
//   runtime.mjs --asset <version> <name> <out> copy one pinned asset to <out>
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lock = loadRuntimeLock();
  const args = process.argv.slice(2);
  const run = async () => {
    if (args[0] === "--stage") {
      const r = await stageRuntime(resolve(args[1] || "."), { lock });
      console.log(`staged nano ${r.elf.version} (elf) + ${r.wasm.version} (wasm) into ${r.dest}`);
    } else if (args[0] === "--asset") {
      const [, version, name, out] = args;
      if (!version || !name || !out) throw new Error("usage: runtime.mjs --asset <version> <name> <out>");
      const r = await ensureRuntime(version, [name], { lock });
      copyFileSync(r.files[name], resolve(out));
      console.log(`${name}@${version} -> ${out}`);
    } else {
      const [version = lock.elf, ...names] = args;
      console.log((await ensureRuntime(version, names, { lock })).dir);
    }
  };
  run().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
