// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Static evidence for Rust apps (ADR-0018). Reads the published .crate (or the
// pinned GitHub tarball): Cargo.toml, Cargo.lock and the app's own sources.
//   - the exact dependency set (Cargo.lock), with the engines each dependency
//     is actually built for (target-specific dependencies evaluated per target)
//   - no Cargo.lock → every --locked build fails (predicted, both engines)
//   - Unix-only std APIs not excluded by cfg → no wasm build
//   - threads, processes, sockets → runtime risks per engine
// Nothing is compiled or executed. Portable: fetch + DecompressionStream only.

import { safeFetch, readCapped } from "../ref.mjs";
import { sha256Hex } from "../canonical.mjs";
import { gunzip, tarEntries, text } from "./archive.mjs";

const LIMITS = { crateBytes: 48 * 1024 * 1024, sourceBytes: 12 * 1024 * 1024, sourceFiles: 3000 };

/** cfg() facts per engine target. */
export const RUST_TARGETS = {
  riscv: { target_os: "linux", target_family: "unix", unix: true, target_arch: "riscv64", target_pointer_width: "64", target_env: "musl", target_vendor: "unknown", target_endian: "little" },
  wasm: { target_os: "wasi", target_family: "wasm", unix: false, target_arch: "wasm32", target_pointer_width: "32", target_env: "p1", target_vendor: "unknown", target_endian: "little" },
};
const TRIPLES = { riscv: "riscv64gc-unknown-linux-musl", wasm: "wasm32-wasip1" };

/**
 * Evaluate a cfg predicate for a target. Three-valued: true, false, or null
 * when it depends on something unknown here (features, debug_assertions …).
 */
export function evalCfg(expr, facts, features = null) {
  const toks = expr.match(/[A-Za-z_][\w]*|"(?:[^"\\]|\\.)*"|[(),=]/g) || [];
  let i = 0;
  const parse = () => {
    const id = toks[i++];
    if ((id === "all" || id === "any" || id === "not") && toks[i] === "(") {
      i++;
      const args = [];
      while (toks[i] !== ")" && i < toks.length) { args.push(parse()); if (toks[i] === ",") i++; }
      i++;
      if (id === "not") return args[0] === null ? null : !args[0];
      if (id === "all") return args.some((a) => a === false) ? false : args.some((a) => a === null) ? null : true;
      return args.some((a) => a === true) ? true : args.some((a) => a === null) ? null : false;
    }
    if (toks[i] === "=") {
      i++;
      const v = JSON.parse(toks[i++]);
      if (id === "feature") return features ? features.has(v) : null;
      if (id === "target_has_atomic") return true;
      if (id in facts) return facts[id] === v;
      return null;
    }
    if (id === "unix") return facts.unix;
    if (id === "windows") return false;
    if (id === "test" || id === "doc" || id === "miri") return false;
    return null; // debug_assertions, custom cfgs
  };
  try { return parse(); } catch { return null; }
}

/** Packages from Cargo.lock: [{ name, version, deps: [name] }]. */
export function parseCargoLock(src) {
  const out = [];
  for (const block of src.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = (/^name\s*=\s*"([^"]+)"/m.exec(block) || [])[1];
    const version = (/^version\s*=\s*"([^"]+)"/m.exec(block) || [])[1];
    const depsBlock = (/^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(block) || [])[1] || "";
    const deps = [...depsBlock.matchAll(/"([^"\s]+)(?:\s+[^"]*)?"/g)].map((m) => m[1]);
    if (name) out.push({ name, version, deps });
  }
  return out;
}

/**
 * Direct dependencies from Cargo.toml with the engines they are built for.
 * Handles [dependencies], [dependencies.x], [target.'cfg(..)'.dependencies],
 * [target.<triple>.dependencies.x]; optional deps count only when the default
 * features enable them.
 * @returns Map<crateName, Set<engine>>
 */
export function directDependencies(toml, features = null) {
  const deps = new Map();
  const add = (name, engines) => { const s = deps.get(name) || new Set(); for (const e of engines) s.add(e); deps.set(name, s); };
  const optional = new Map();
  let section = null;
  for (const raw of toml.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    const h = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (h) { section = h[1].trim(); continue; }
    if (!section) continue;
    const kv = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    const ctx = depSection(section);
    if (!ctx) continue;
    if (ctx.name) { // [dependencies.foo] / [target.x.dependencies.foo]
      if (!deps.has(ctx.name)) add(ctx.name, ctx.engines);
      if (kv && kv[1] === "optional" && /true/.test(kv[2])) optional.set(ctx.name, true);
      if (kv && kv[1] === "package") renamePkg(deps, ctx.name, JSON.parse(kv[2].trim()));
      continue;
    }
    if (!kv) continue;
    add(kv[1], ctx.engines);
    if (/optional\s*=\s*true/.test(kv[2])) optional.set(kv[1], true);
    const pk = /package\s*=\s*"([^"]+)"/.exec(kv[2]);
    if (pk) renamePkg(deps, kv[1], pk[1]);
  }
  const enabled = defaultFeatureDeps(toml, features);
  // An optional dependency no enabled feature turns on is not built at all:
  // record it with no engines (not "unknown", which would mean "all").
  for (const [name] of optional) if (!enabled.has(name)) deps.set(name, new Set());
  return deps;

  function depSection(s) {
    let m = /^dependencies(?:\.([A-Za-z0-9_-]+))?$/.exec(s);
    if (m) return { engines: ["riscv", "wasm"], name: m[1] || null };
    m = /^target\.(?:'([^']+)'|"([^"]+)"|([^.\s]+))\.dependencies(?:\.([A-Za-z0-9_-]+))?$/.exec(s);
    if (!m) return null;
    const spec = m[1] || m[2] || m[3];
    const engines = Object.keys(RUST_TARGETS).filter((e) => {
      if (spec.startsWith("cfg(")) return evalCfg(spec.slice(4, -1), RUST_TARGETS[e], features) !== false;
      return spec === TRIPLES[e];
    });
    return { engines, name: m[4] || null };
  }
}
function renamePkg(deps, alias, pkg) { if (alias !== pkg && deps.has(alias)) { deps.set(pkg, deps.get(alias)); deps.delete(alias); } }

/** Dependency names the default features (transitively) enable. */
function defaultFeatureDeps(toml, features) {
  const feat = new Map();
  const m = /^\[features\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(toml);
  // Arrays may span lines (cargo's normalized Cargo.toml writes them that way).
  if (m) for (const kv of m[1].replace(/\s+#[^\n]*/g, "").matchAll(/^\s*"?([A-Za-z0-9_-]+)"?\s*=\s*\[([\s\S]*?)\]/gm))
    feat.set(kv[1], [...kv[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  const out = new Set();
  const seen = new Set();
  const walk = (f) => {
    if (seen.has(f)) return; seen.add(f);
    for (const item of feat.get(f) || []) {
      if (item.startsWith("dep:")) { out.add(item.slice(4)); continue; }
      const [a] = item.split(/\??\//);
      if (feat.has(a)) walk(a); else out.add(a);
    }
    if (!feat.has(f)) out.add(f); // an optional dependency used as a feature name
  };
  for (const f of features ? [...features] : ["default"]) walk(f);
  return out;
}

/** Engine set of every package in the lock: propagated from the root's direct deps. */
export function packageEngines(lock, rootName, direct) {
  const byName = new Map();
  for (const p of lock) { if (!byName.has(p.name)) byName.set(p.name, []); byName.get(p.name).push(p); }
  const engines = new Map(); // "name@version" → Set
  const root = (byName.get(rootName) || [])[0];
  const queue = [];
  const push = (name, set) => {
    for (const p of byName.get(name) || []) {
      const k = `${p.name}@${p.version}`;
      const cur = engines.get(k) || new Set();
      const before = cur.size;
      for (const e of set) cur.add(e);
      engines.set(k, cur);
      if (cur.size !== before) queue.push(p);
    }
  };
  if (root) for (const d of root.deps) push(d, direct.get(d) || new Set(["riscv", "wasm"]));
  while (queue.length) { const p = queue.shift(); for (const d of p.deps) push(d, engines.get(`${p.name}@${p.version}`)); }
  return engines;
}

/**
 * Unix-only std usage not excluded for wasm by cfg. Returns [{file, line}].
 * Approximation: a use counts as gated if a #[cfg]/#![cfg] on the line, on an
 * enclosing item (by indentation) or on the module declaring the file
 * evaluates false for wasm.
 */
export function ungatedUnixUses(files, facts = RUST_TARGETS.wasm) {
  const gatedMods = new Set();
  for (const f of files) {
    const lines = f.src.split("\n");
    lines.forEach((l, i) => {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/.exec(l);
      if (m && attrsAbove(lines, i).some((c) => evalCfg(c, facts) === false)) gatedMods.add(m[1]);
    });
  }
  const hits = [];
  for (const f of files) {
    const stem = f.name.replace(/^.*\//, "").replace(/\.rs$/, "");
    const dirMod = /\/([^/]+)\/mod\.rs$/.exec(f.name)?.[1];
    if (gatedMods.has(stem) || (dirMod && gatedMods.has(dirMod))) continue;
    if (/^\s*#!\[cfg\(([\s\S]*?)\)\]/m.test(f.src) && evalCfg(/^\s*#!\[cfg\(([\s\S]*?)\)\]/m.exec(f.src)[1], facts) === false) continue;
    const lines = f.src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!/std::os::unix|std::os::fd::|os::unix::(?:fs|io|process|ffi|net)/.test(lines[i]) || /^\s*\/\//.test(lines[i])) continue;
      if (!gatedAt(lines, i, facts)) { hits.push({ file: f.name, line: i + 1 }); }
    }
  }
  return hits;
}
function attrsAbove(lines, i) {
  const out = [];
  for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
    const l = lines[j].trim();
    if (l === "" || l.startsWith("//")) continue;
    if (!l.startsWith("#[")) break;
    const m = /^#\[cfg\((.*)\)\]$/.exec(l);
    if (m) out.push(m[1]);
  }
  const inline = /^\s*#\[cfg\((.*?)\)\]/.exec(lines[i]);
  if (inline) out.push(inline[1]);
  return out;
}
const ITEM_START = /^\s*(?:#\[|pub(?:\([^)]*\))?\s+|async\s+|unsafe\s+|const\s+|extern\s+)*(?:fn|impl|mod|struct|enum|trait|static|const|macro_rules!|extern|unsafe\s+impl|unsafe\s+fn)\b/;
function gatedAt(lines, i, facts) {
  if (attrsAbove(lines, i).some((c) => evalCfg(c, facts) === false)) return true;
  let indent = lines[i].match(/^\s*/)[0].length;
  for (let j = i - 1; j >= 0 && indent > 0; j--) {
    const l = lines[j];
    if (!l.trim() || /^\s*\/\//.test(l)) continue;
    const ind = l.match(/^\s*/)[0].length;
    if (ind < indent && /\{\s*$/.test(l)) {
      // A multi-line signature: the attributes sit above where the item starts.
      let h = j;
      for (let k = j; k >= 0 && k >= j - 12; k--) {
        const lk = lines[k];
        if (lk.match(/^\s*/)[0].length === ind && ITEM_START.test(lk)) { h = k; break; }
      }
      if (attrsAbove(lines, h).some((c) => evalCfg(c, facts) === false)) return true;
      indent = ind;
    }
  }
  return false;
}

const SOFT_PATTERNS = [
  { re: /\bstd::thread::(?:spawn|scope|Builder)|\bthread::(?:spawn|scope)\(/, capability: "threads.parallel", why: "spawns threads" },
  { re: /\bstd::process::Command|\bprocess::Command\b|\bCommand::new\(/, capability: "process.spawn", why: "starts processes" },
  { re: /\bTcpListener::bind|\bUdpSocket::bind/, capability: "net.listen", why: "listens on a socket" },
  { re: /\bTcpStream::connect/, capability: "net.outbound", why: "opens TCP connections" },
];
const SOFT_CRATES = {
  rayon: { capability: "threads.parallel", why: "uses rayon (thread pool)" },
  crossbeam: { capability: "threads.parallel", why: "uses crossbeam threads" },
  reqwest: { capability: "net.outbound", why: "uses reqwest (HTTP client)" },
  ureq: { capability: "net.outbound", why: "uses ureq (HTTP client)" },
  hyper: { capability: "net.outbound", why: "uses hyper" },
  tokio: { capability: "threads.parallel", why: "uses the tokio runtime" },
  termios: { capability: "tty.termios", why: "uses termios" },
  crossterm: { capability: "tty.termios", why: "uses crossterm (terminal modes)" },
  termion: { capability: "tty.termios", why: "uses termion (terminal modes)" },
};

/**
 * @param {object} resolved  a resolved Rust app (source.kind "crate" or "git")
 * @param {object} opts      { fetchFn, githubToken }
 */
export async function rustEvidence(resolved, opts = {}) {
  const fopts = { fetchFn: opts.fetchFn, githubToken: opts.githubToken };
  const s = resolved.source;
  let url;
  if (s.kind === "crate") url = s.url;
  else if (s.kind === "git") {
    const [, owner, repo] = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(s.repo) || [];
    url = `https://api.github.com/repos/${owner}/${repo}/tarball/${s.commit}`;
  } else return { notes: [`no Rust source for ${s.kind}`], complete: false };
  const res = await safeFetch(url, fopts);
  if (!res.ok) throw new Error(`source archive: HTTP ${res.status}`);
  const gz = await readCapped(res, LIMITS.crateBytes);
  if (s.kind === "crate" && s.sha256 && (await sha256Hex(gz)) !== s.sha256) throw new Error(".crate does not match its crates.io checksum");
  const tar = await gunzip(gz, 4 * LIMITS.crateBytes);

  // Crate root: the shallowest Cargo.toml naming the package (a workspace's
  // member for git sources).
  const files = new Map();
  let srcBytes = 0, truncated = false;
  for (const e of tarEntries(tar)) {
    if (e.type !== "file") continue;
    const rel = e.name.replace(/^[^/]+\//, "");
    if (/(^|\/)(Cargo\.toml|Cargo\.lock)$/.test(rel) || (rel.endsWith(".rs") && !/(^|\/)(tests|benches|examples|target)\//.test(rel))) {
      if (files.size >= LIMITS.sourceFiles || srcBytes + e.data.length > LIMITS.sourceBytes) { truncated = true; continue; }
      srcBytes += e.data.length;
      files.set(rel, text(e.data));
    }
  }
  const crateName = s.kind === "crate" ? s.name : resolved.name;
  const tomlPath = [...files.keys()].filter((p) => p.endsWith("Cargo.toml")).sort((a, b) => a.split("/").length - b.split("/").length)
    .find((p) => new RegExp(`^\\s*name\\s*=\\s*"${crateName}"`, "m").test(files.get(p))) || (files.has("Cargo.toml") ? "Cargo.toml" : null);
  const root = tomlPath ? tomlPath.replace(/Cargo\.toml$/, "") : "";
  const toml = tomlPath ? files.get(tomlPath) : "";
  // A workspace member's lock lives at the workspace root.
  const lockPath = [`${root}Cargo.lock`, "Cargo.lock"].find((p) => files.has(p));
  const notes = [];
  const predicted = [];
  const needs = [];
  const packages = [];

  if (!lockPath) {
    for (const engine of ["wasm", "riscv"]) predicted.push({ engine, module: null, what: "missing-lockfile", detail: `${crateName} ${resolved.version} ships no Cargo.lock, and factory builds are --locked (reproducible dependency set), so the build stops before compiling` });
  } else {
    const lock = parseCargoLock(files.get(lockPath));
    const direct = directDependencies(toml, resolved.features ? new Set(String(resolved.features).split(",")) : null);
    const eng = packageEngines(lock, crateName, direct);
    for (const p of lock) {
      if (p.name === crateName) continue;
      const e = eng.get(`${p.name}@${p.version}`);
      if (!e || e.size === 0) continue; // not built for any engine target
      packages.push({ name: p.name, version: p.version, scope: "dependency", engines: [...e] });
    }
    for (const [name, info] of Object.entries(SOFT_CRATES)) {
      const hit = packages.find((p) => p.name === name);
      if (hit) needs.push({ capability: info.capability, strength: "soft", why: info.why, source: "Cargo.lock", engines: hit.engines });
    }
  }

  // The app's own sources.
  // build.rs runs on the build host, not on the engine: not runtime evidence.
  const own = [...files].filter(([p]) => p.startsWith(root) && p.endsWith(".rs") && !p.slice(root.length).includes("/vendor/") && !/(^|\/)build\.rs$/.test(p)).map(([name, src]) => ({ name, src }));
  const unix = ungatedUnixUses(own);
  if (unix.length) needs.push({ capability: "std.unix", strength: "hard", why: `uses std::os::unix without excluding it for wasm (${unix.slice(0, 3).map((h) => `${h.file}:${h.line}`).join(", ")}${unix.length > 3 ? ", …" : ""})`, source: unix[0].file, engines: ["wasm"] });
  for (const p of SOFT_PATTERNS) {
    const f = own.find((x) => p.re.test(x.src));
    if (f) needs.push({ capability: p.capability, strength: "soft", why: `${p.why} (${f.name})`, source: f.name });
  }
  if (truncated) notes.push("rust: source larger than the scan limit; not every file was examined");
  notes.push(`rust: ${packages.length} dependencies from ${lockPath || "no Cargo.lock"}, ${own.length} source files scanned`);
  return { packages, needs, predicted, notes, complete: !!lockPath && !truncated };
}
