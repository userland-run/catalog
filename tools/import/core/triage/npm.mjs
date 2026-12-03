// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Static evidence for npm apps (ADR-0018, ADR-0019): resolve the dependency
// tree from registry metadata (as npm lays it out: hoisted where possible,
// nested on conflict), then read every package tarball — verified against its
// sha512 integrity — for what decides the JS engines:
//   - native code: a native build script (node-gyp, prebuild, cmake-js),
//     compiled .node files, or platform-binary packages (os/cpu optional deps)
//   - the Node built-in modules it uses (nodert supports most, not all)
// Nothing is installed and no script runs. The resolved tree is returned so the
// app can later be assembled byte-for-byte the same, without a container.
// Portable: fetch + WebCrypto + DecompressionStream only.

import { safeFetch, readCapped, fetchJson } from "../ref.mjs";
import { NPM, npmPath, integrityHex } from "../resolve.mjs";
import { maxSatisfying } from "./semver.mjs";
import { gunzip, tarEntries, text } from "./archive.mjs";

const LIMITS = { packages: 400, tarballBytes: 48 * 1024 * 1024, packumentBytes: 24 * 1024 * 1024 };
const ABBREV = { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" };

export const NODE_BUILTINS = new Set(["assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector", "inspector/promises", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises", "repl", "sqlite", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys", "test", "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib"]);
const NATIVE_SCRIPT = /node-gyp|prebuild|node-pre-gyp|cmake-js|napi|gyp\b/;

async function sha512Hex(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-512", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Resolve the install tree.
 * @returns {{ tree: Array<{path,name,version,tarball,integrity,hasInstallScript,os,cpu,deprecated}>, notes, complete, platformOptional }}
 *   path is relative to the app package root ("node_modules/a/node_modules/b").
 */
export async function resolveNpmTree(resolved, opts = {}) {
  const fopts = { fetchFn: opts.fetchFn };
  const notes = [];
  let complete = true;
  const packuments = new Map();
  async function packument(name) {
    if (packuments.has(name)) return packuments.get(name);
    const doc = await fetchJson(`${NPM}/${npmPath(name)}`, { ...fopts, headers: ABBREV, maxBytes: LIMITS.packumentBytes });
    // Keep only what resolution needs; drop the rest (Worker memory).
    const slim = { latest: doc["dist-tags"]?.latest || null, versions: Object.fromEntries(Object.entries(doc.versions || {}).map(([v, d]) => [v, {
      dependencies: d.dependencies || {}, optionalDependencies: d.optionalDependencies || {}, peerDependencies: d.peerDependencies || {},
      peerDependenciesMeta: d.peerDependenciesMeta || {}, dist: { tarball: d.dist?.tarball, integrity: d.dist?.integrity },
      hasInstallScript: !!d.hasInstallScript, os: d.os || null, cpu: d.cpu || null, deprecated: d.deprecated || null,
    }])) };
    packuments.set(name, slim);
    return slim;
  }

  const tree = new Map(); // path → entry
  const platformOptional = [];
  const queue = [];
  const depsOf = (d) => {
    const out = { ...d.dependencies };
    for (const [n, r] of Object.entries(d.peerDependencies || {})) if (!d.peerDependenciesMeta?.[n]?.optional && !(n in out)) out[n] = r;
    return { required: out, optional: d.optionalDependencies || {} };
  };
  const rootDeps = depsOf({ dependencies: resolved.npm.dependencies, optionalDependencies: resolved.npm.optionalDependencies, peerDependencies: {} });
  queue.push({ path: "", ...rootDeps });

  const findUp = (parentPath, name) => {
    let p = parentPath;
    for (;;) {
      const cand = p ? `${p}/node_modules/${name}` : `node_modules/${name}`;
      if (tree.has(cand)) return tree.get(cand);
      if (!p) return null;
      const i = p.lastIndexOf("/node_modules/");
      p = i >= 0 ? p.slice(0, i) : "";
    }
  };

  while (queue.length) {
    const { path: parent, required, optional } = queue.shift();
    const entries = [...Object.entries(required).map(([n, r]) => [n, r, false]), ...Object.entries(optional).map(([n, r]) => [n, r, true])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [name, range, isOptional] of entries) {
      if (tree.size >= LIMITS.packages) { complete = false; notes.push(`npm: more than ${LIMITS.packages} packages; the rest was not examined`); queue.length = 0; break; }
      if (/^(npm:|file:|link:|git|https?:|github:)|\//.test(String(range)) && !/^[\d^~<>=*x |.-]/.test(String(range))) {
        complete = false; notes.push(`npm: ${name}@${range} is not a registry range; not examined`); continue;
      }
      const existing = findUp(parent, name);
      if (existing && maxSatisfying([existing.version], range)) continue;
      let pk;
      try { pk = await packument(name); }
      catch (e) { if (isOptional) continue; complete = false; notes.push(`npm: ${name}: ${String(e.message || e).slice(0, 100)}`); continue; }
      const version = maxSatisfying(Object.keys(pk.versions), range, pk.latest);
      if (!version) { if (!isOptional) { complete = false; notes.push(`npm: no version of ${name} satisfies ${range}`); } continue; }
      const d = pk.versions[version];
      // Platform-binary packages (os/cpu restricted optionals, e.g. @esbuild/linux-x64)
      // are native code; npm would install the one matching the host.
      if (isOptional && (d.os || d.cpu)) { platformOptional.push({ name, version, os: d.os, cpu: d.cpu, parent: parent || "(app)" }); continue; }
      const path = !tree.has(`node_modules/${name}`) ? `node_modules/${name}` : `${parent ? `${parent}/` : ""}node_modules/${name}`;
      const entry = { path, name, version, tarball: d.dist.tarball, integrity: d.dist.integrity, hasInstallScript: d.hasInstallScript, os: d.os, cpu: d.cpu, deprecated: d.deprecated, optional: isOptional };
      tree.set(path, entry);
      queue.push({ path, ...depsOf(d) });
    }
  }
  return { tree: [...tree.values()].sort((a, b) => (a.path < b.path ? -1 : 1)), notes, complete, platformOptional };
}

/**
 * Calls to individual functions of built-in modules that an engine may lack
 * (fs streams on nodert): [{api: "fs.createReadStream"}]. Matches `fs.x(`,
 * `fs.promises`-style access and destructuring from require/import.
 */
const WATCHED_APIS = ["createReadStream", "createWriteStream", "accessSync", "mkdtemp", "mkdtempSync", "cp", "cpSync", "opendir", "opendirSync", "utimes", "utimesSync", "chown", "chownSync"];
export function apiUses(src) {
  const out = new Set();
  for (const f of WATCHED_APIS) {
    if (new RegExp(`\\bfs\\.${f}\\s*\\(`).test(src) || new RegExp(`\\{[^}]*\\b${f}\\b[^}]*\\}\\s*=\\s*require\\(\\s*["'](?:node:)?fs["']`).test(src) || new RegExp(`import\\s*\\{[^}]*\\b${f}\\b[^}]*\\}\\s*from\\s*["'](?:node:)?fs["']`).test(src)) out.add(`fs.${f}`);
  }
  return [...out];
}

/** Node built-ins a JS source uses: [{name, how: "esm"|"require"|"dynamic"}] */
export function builtinUses(src) {
  const out = [];
  const add = (spec, how) => { const n = spec.replace(/^node:/, ""); if (NODE_BUILTINS.has(n)) out.push({ name: n, how }); };
  for (const m of src.matchAll(/\brequire\(\s*["']([^"'\s]+)["']\s*\)/g)) add(m[1], "require");
  for (const m of src.matchAll(/^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?["']([^"'\s]+)["']/gm)) add(m[1], "esm");
  for (const m of src.matchAll(/^\s*export\s+[\w*{}\s,]+\s+from\s+["']([^"'\s]+)["']/gm)) add(m[1], "esm");
  for (const m of src.matchAll(/\bimport\(\s*["']([^"'\s]+)["']\s*\)/g)) add(m[1], "dynamic");
  return out;
}

/**
 * @param {object} resolved  a resolved npm app (resolve.mjs resolveNpm)
 * @param {object} opts      { fetchFn }
 */
export async function npmEvidence(resolved, opts = {}) {
  const t = await resolveNpmTree(resolved, opts);
  const notes = [...t.notes];
  let complete = t.complete;
  const needs = [];
  const builtins = new Map(); // name → { strength, source }
  const apis = new Map();     // "fs.createReadStream" → { strength, source }
  const native = [];
  const app = { path: "", name: resolved.source.name, version: resolved.version, tarball: resolved.source.url, integrity: resolved.source.integrity, hasInstallScript: resolved.npm.hasInstallScript };

  // A missing built-in is a hard fact only when the bin entry itself uses it;
  // anywhere else it may be an unused code path (prettier's experimental CLI).
  const entries = new Set(Object.values(resolved.npm.bin || {}).map((p) => String(p).replace(/^\.\//, "")));
  let fetched = 0;
  for (const p of [app, ...t.tree]) {
    if (fetched > LIMITS.tarballBytes) { complete = false; notes.push(`npm: packages beyond ${LIMITS.tarballBytes >> 20} MiB were not read`); break; }
    const res = await safeFetch(p.tarball, { fetchFn: opts.fetchFn });
    if (!res.ok) { complete = false; notes.push(`npm: ${p.name}@${p.version} tarball: HTTP ${res.status}`); continue; }
    const tgz = await readCapped(res, 64 * 1024 * 1024);
    fetched += tgz.length;
    if ((await sha512Hex(tgz)) !== integrityHex(p.integrity)) throw new Error(`${p.name}@${p.version}: tarball does not match its sha512 integrity`);
    let hasNodeFile = false;
    for (const e of tarEntries(await gunzip(tgz, 256 * 1024 * 1024))) {
      if (e.type !== "file") continue;
      const rel = e.name.replace(/^[^/]+\//, "");
      if (rel.endsWith(".node")) hasNodeFile = true;
      if (!/\.(c|m)?js$/.test(rel) || /\.min\.js$/.test(rel) || /(^|\/)(test|tests|__tests__|example|examples|docs?)\//.test(rel) || e.data.length > 4 * 1024 * 1024) continue;
      const isEntry = p === app && entries.has(rel);
      const js = text(e.data);
      for (const u of builtinUses(js)) {
        const strength = isEntry && u.how !== "dynamic" ? "hard" : "soft";
        const prev = builtins.get(u.name);
        if (!prev || (strength === "hard" && prev.strength === "soft")) builtins.set(u.name, { strength, source: `${p.name}/${rel}` });
      }
      for (const a of apiUses(js)) {
        const strength = isEntry ? "hard" : "soft";
        const prev = apis.get(a);
        if (!prev || (strength === "hard" && prev.strength === "soft")) apis.set(a, { strength, source: `${p.name}/${rel}` });
      }
    }
    if (hasNodeFile) native.push({ pkg: `${p.name}@${p.version}`, why: "ships compiled .node files" });
    if (p.hasInstallScript) {
      // Look at the script itself: a native build is fatal, a banner is not.
      let scripts = {}, gyp = false;
      try { const d = await fetchJson(`${NPM}/${npmPath(p.name)}/${p.version}`, { fetchFn: opts.fetchFn }); scripts = d.scripts || {}; gyp = !!d.gypfile; } catch { /* unknown */ }
      const s = [scripts.preinstall, scripts.install, scripts.postinstall].filter(Boolean).join(" && ");
      if (gyp || NATIVE_SCRIPT.test(s)) native.push({ pkg: `${p.name}@${p.version}`, why: `builds native code at install (${(s || "binding.gyp").slice(0, 80)})` });
      else needs.push({ capability: "native-addon", strength: "soft", why: `${p.name}@${p.version} has an install script that is not run (${s.slice(0, 80) || "unknown"})`, source: p.name });
    }
  }
  for (const n of native) needs.push({ capability: "native-addon", strength: "hard", why: `${n.pkg} ${n.why}`, source: n.pkg });
  if (t.platformOptional.length) {
    // Platform-binary optionals + an install script on the package that owns
    // them is the native-binary distribution pattern (esbuild, swc, lightningcss):
    // the JavaScript is a launcher for the binary.
    const owners = new Set(t.platformOptional.map((x) => x.parent));
    const withScript = [app, ...t.tree].filter((p) => (owners.has(p.path || "(app)")) && p.hasInstallScript);
    const sample = t.platformOptional.slice(0, 3).map((x) => x.name).join(", ") + (t.platformOptional.length > 3 ? ", …" : "");
    if (withScript.length) needs.push({ capability: "native-addon", strength: "hard", why: `${withScript.map((p) => `${p.name}@${p.version}`).join(", ")} is a launcher for a platform-specific native binary (${sample})`, source: "optionalDependencies" });
    else needs.push({ capability: "native-addon", strength: "soft", why: `platform-specific binary packages are optional dependencies (${sample}); the app may fall back to JavaScript`, source: "optionalDependencies" });
  }
  const bl = [...builtins].map(([name, v]) => ({ name, ...v }));
  const al = [...apis].map(([api, v]) => ({ api, ...v }));
  const positive = {};
  if (complete && !needs.length && !al.length) positive.node = `pure JavaScript: ${t.tree.length} dependencies, no native code, no install scripts`;
  notes.push(`npm: ${t.tree.length} dependencies resolved, ${Math.round(fetched / 1024)} KiB of packages read`);
  return {
    packages: t.tree.map((p) => ({ name: p.name, version: p.version, scope: "dependency" })),
    needs, builtins: bl, apis: al, positive, notes, complete,
    facts: { npm: { tree: t.tree.map(({ path, name, version, tarball, integrity }) => ({ path, name, version, tarball, integrity })), app: { name: app.name, version: app.version, tarball: app.tarball, integrity: app.integrity }, bin: resolved.npm.bin } },
  };
}
