// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Static evidence for Go apps (ADR-0018). Reads the module zip(s) from the Go
// module proxy and walks the main package's import graph per engine target,
// predicting the two build failures that dominated real imports:
//   - an imported package has no files for the target
//     ("build constraints exclude all Go files")
//   - a symbol used by an included file is only declared in files for other
//     platforms ("undefined: X") — e.g. a dependency with no wasip1 code.
// Nothing is compiled or executed. Bounded: modules, bytes, packages.
// Portable: fetch + DecompressionStream only.

import { safeFetch, readCapped } from "../ref.mjs";
import { sha256Hex } from "../canonical.mjs";
import { zipSlim, gunzip, tarEntries, text, ArchiveLimit } from "./archive.mjs";
import { GO_TARGETS, goTags, fileFacts, factsIncluded, factsOnSomePlatform, codeFacts } from "./goconstraint.mjs";

const TARGETS = Object.entries(GO_TARGETS).map(([engine, t]) => ({ engine, ...t, tags: goTags(t) }));

/**
 * Facts of one file, computed once; the source text itself is dropped. Files
 * that compile for an engine target keep their identifier facts for
 * reference checks; platform variants keep only their declarations.
 */
function analyze(name, src) {
  const ff = fileFacts(name, src);
  ff.inc = Object.fromEntries(TARGETS.map((t) => [t.engine, factsIncluded(ff, t, t.tags)]));
  ff.variant = factsOnSomePlatform(ff);
  const EMPTY = { idents: new Set(), locals: new Set(), selectors: new Set() };
  ff.code = Object.values(ff.inc).some(Boolean) && !ff.generated ? codeFacts(src) : EMPTY;
  return ff;
}

const LIMITS = { modules: 40, zipBytes: 40 * 1024 * 1024, packages: 600 };

/** proxy.golang.org path escaping: uppercase letters become '!' + lowercase. */
const escapeModule = (p) => p.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
const isStd = (p) => !p.split("/")[0].includes(".");

export function parseGoMod(src) {
  const s = src.replace(/\/\/[^\n]*/g, "");
  const mod = (/^\s*module\s+("?)([^\s"]+)\1/m.exec(s) || [])[2] || null;
  const go = (/^\s*go\s+(\d+\.\d+)/m.exec(s) || [])[1] || null;
  const require = new Map();
  const replace = new Map();
  const addReq = (line) => { const m = /^\s*([^\s]+)\s+(v[^\s]+)/.exec(line); if (m) require.set(m[1], m[2]); };
  const addRep = (line) => { const m = /^\s*([^\s]+)(?:\s+v[^\s]+)?\s*=>\s*([^\s]+)(?:\s+(v[^\s]+))?/.exec(line); if (m) replace.set(m[1], { path: m[2], version: m[3] || null }); };
  for (const m of s.matchAll(/^\s*require\s*\(([\s\S]*?)\)/gm)) m[1].split("\n").forEach(addReq);
  for (const m of s.matchAll(/^\s*require\s+([^\s(][^\n]*)$/gm)) addReq(m[1]);
  for (const m of s.matchAll(/^\s*replace\s*\(([\s\S]*?)\)/gm)) m[1].split("\n").forEach(addRep);
  for (const m of s.matchAll(/^\s*replace\s+([^\s(][^\n]*)$/gm)) addRep(m[1]);
  return { module: mod, go, require, replace };
}

/**
 * A lazily-read module: its zip (or tarball) stays compressed; package
 * directories are extracted when first needed.
 */
class ModuleSource {
  constructor(path, version, { zip = null, files = null }) { this.path = path; this.version = version; this.zip = zip; this.files = files; this.cache = new Map(); }
  static async fromZip(path, version, zipBytes) {
    const prefix = `${path}@${version}/`;
    const keep = (n) => n.startsWith(prefix) && (n.endsWith(".go") || n === `${prefix}go.mod`);
    const m = new ModuleSource(path, version, { zip: zipSlim(zipBytes, keep) });
    m.prefix = prefix;
    m.keep = keep;
    return m;
  }
  /** Files of a package directory (relative to the module root), as analyzed facts. */
  async dir(rel) {
    if (this.cache.has(rel)) return this.cache.get(rel);
    if (!this.zip && !this.files && this.refetch) this.zip = zipSlim(await this.refetch(), this.keep); // released earlier, needed again
    let out = [];
    const want = (n) => {
      const r = this.prefix ? n.slice(this.prefix.length) : n;
      if (!n.startsWith(this.prefix || "") || !r.endsWith(".go") || r.endsWith("_test.go")) return false;
      const d = r.includes("/") ? r.slice(0, r.lastIndexOf("/")) : "";
      return d === rel;
    };
    if (this.zip) {
      for (const n of this.zip.names.filter(want)) {
        const b = await this.zip.read(n, 2 * 1024 * 1024);
        if (b) out.push(analyze(n.slice(this.prefix.length), text(b)));
      }
    } else if (this.files) {
      out = [...this.files].filter(([n]) => want(n)).map(([n, src]) => analyze(n, src));
    }
    this.cache.set(rel, out);
    return out;
  }
  /** Free the archive once the package walk is done (only facts are needed after). */
  release() { this.zip = null; this.files = null; }
}

async function fetchModuleZip(mod, version, opts) {
  const url = `https://proxy.golang.org/${escapeModule(mod)}/@v/${version}.zip`;
  const res = await safeFetch(url, opts);
  if (!res.ok) throw new Error(`module proxy: ${mod}@${version}: HTTP ${res.status}`);
  return readCapped(res, LIMITS.zipBytes);
}

/**
 * @param {object} resolved  a resolved Go app (source.kind "gomod" or "git")
 * @param {object} opts      { fetchFn, githubToken }
 */
export async function goEvidence(resolved, opts = {}) {
  const notes = [];
  let complete = true;
  const fopts = { fetchFn: opts.fetchFn, githubToken: opts.githubToken };

  // ---- the main module ------------------------------------------------------
  let main;
  if (resolved.source.kind === "gomod") {
    const zip = await fetchModuleZip(resolved.source.module, resolved.source.version, fopts);
    if (resolved.source.sha256 && (await sha256Hex(zip)) !== resolved.source.sha256) throw new Error("module zip does not match its resolved sha256");
    main = await ModuleSource.fromZip(resolved.source.module, resolved.source.version, zip);
  } else if (resolved.source.kind === "git") {
    const [, owner, repo] = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(resolved.source.repo) || [];
    const res = await safeFetch(`https://api.github.com/repos/${owner}/${repo}/tarball/${resolved.source.commit}`, fopts);
    if (!res.ok) throw new Error(`source tarball: HTTP ${res.status}`);
    const tar = await gunzip(await readCapped(res, LIMITS.zipBytes));
    const files = new Map();
    for (const e of tarEntries(tar)) {
      if (e.type !== "file") continue;
      const rel = e.name.replace(/^[^/]+\//, "");
      if ((rel.endsWith(".go") && !rel.endsWith("_test.go") && e.data.length <= 2 * 1024 * 1024) || rel === "go.mod") files.set(rel, text(e.data));
    }
    const gm = parseGoMod(files.get("go.mod") || "");
    main = new ModuleSource(gm.module || resolved.goModule, resolved.source.commit, { files });
    main.goMod = files.get("go.mod") || "";
  } else return { notes: [`no Go source for ${resolved.source.kind}`], complete: false };

  const goModSrc = main.goMod ?? text((await main.zip.read(`${main.prefix}go.mod`)) || new Uint8Array());
  const gm = parseGoMod(goModSrc);
  const modulePath = gm.module || resolved.goModule || resolved.source.module;
  const packages = [...gm.require].map(([name, version]) => ({ name, version, scope: "dependency" }));

  // ---- module loading ---------------------------------------------------------
  const modules = new Map([[modulePath, main]]);
  const failedModules = new Set();
  const moduleFor = (importPath) => {
    let best = null;
    for (const m of [modulePath, ...gm.require.keys()]) if ((importPath === m || importPath.startsWith(m + "/")) && (!best || m.length > best.length)) best = m;
    return best;
  };
  async function loadModule(m) {
    if (modules.has(m)) return modules.get(m);
    if (failedModules.has(m)) return null;
    if (modules.size >= LIMITS.modules) { complete = false; notes.push(`module limit reached (${LIMITS.modules}); later dependencies not examined`); failedModules.add(m); return null; }
    let path = m, version = gm.require.get(m);
    const rep = gm.replace.get(m);
    if (rep) { if (rep.path.startsWith(".") || rep.path.startsWith("/")) { complete = false; notes.push(`${m} is replaced by a local path; not examined`); failedModules.add(m); return null; } path = rep.path; version = rep.version || version; }
    try {
      const src = await ModuleSource.fromZip(path, version, await fetchModuleZip(path, version, fopts));
      src.requiredAs = m;
      src.refetch = () => fetchModuleZip(path, version, fopts);
      modules.set(m, src);
      return src;
    } catch (e) {
      complete = false;
      notes.push(`could not read ${m}@${version}: ${String(e.message || e).slice(0, 120)}`);
      failedModules.add(m);
      return null;
    }
  }

  // ---- package graph (union of what either target needs) ----------------------
  const pkgs = new Map(); // import path → { module, version, files: [facts] }
  const mainRel = (resolved.goPackage || ".").replace(/^\.\/?/, "").replace(/\/$/, "");
  const mainImport = mainRel ? `${modulePath}/${mainRel}` : modulePath;
  const queue = [mainImport];
  const targets = TARGETS;
  while (queue.length) {
    const ip = queue.shift();
    if (pkgs.has(ip)) continue;
    if (pkgs.size >= LIMITS.packages) { complete = false; notes.push(`package limit reached (${LIMITS.packages})`); break; }
    const m = moduleFor(ip);
    if (!m) { complete = false; notes.push(`no module in go.mod provides ${ip}`); pkgs.set(ip, null); continue; }
    const src = await loadModule(m);
    if (!src) { pkgs.set(ip, null); continue; }
    const rel = ip === m ? "" : ip.slice(m.length + 1);
    let files;
    try { files = await src.dir(rel); }
    catch (e) { if (e instanceof ArchiveLimit) { complete = false; notes.push(String(e.message)); pkgs.set(ip, null); continue; } throw e; }
    pkgs.set(ip, { module: m, version: src.version, files });
    for (const f of files) {
      if (!Object.values(f.inc).some(Boolean)) continue;
      for (const imp of f.imports) if (!isStd(imp.path) && imp.path !== "C" && !pkgs.has(imp.path)) queue.push(imp.path);
    }
    // Keep only archives the remaining walk still needs (Worker memory is 128 MB);
    // a released one is fetched again if a later import reaches into it.
    const pending = new Set(queue.map(moduleFor));
    for (const [name, ms] of modules) if (name !== modulePath && !pending.has(name)) ms.release();
  }
  for (const m of modules.values()) m.release();

  // ---- per target: what would fail to compile ----------------------------------
  const predicted = [];
  const needs = [];
  const seenStd = new Set();
  for (const t of targets) {
    const info = new Map(); // import path → { name, included, missing:Set, decls }
    for (const [ip, p] of pkgs) {
      if (!p) continue;
      const inc = p.files.filter((f) => f.inc[t.engine]);
      // Only files excluded *because of the platform* declare platform variants;
      // generators (//go:build ignore), cgo-only and custom-tag files do not count.
      const exc = p.files.filter((f) => !f.inc[t.engine] && f.variant);
      const declIn = new Set(); for (const f of inc) for (const n of f.decls) declIn.add(n);
      const missing = new Set(); for (const f of exc) for (const n of f.decls) if (!declIn.has(n)) missing.add(n);
      info.set(ip, { pkgName: (inc[0] || p.files[0])?.pkg || ip.split("/").pop(), inc, missing, module: p.module, version: p.version });
    }
    // Walk only what this target actually reaches from the main package.
    const reach = new Set(); const stack = [mainImport];
    while (stack.length) {
      const ip = stack.pop();
      if (reach.has(ip) || !info.has(ip)) continue;
      reach.add(ip);
      for (const f of info.get(ip).inc) for (const imp of f.imports) {
        if (isStd(imp.path)) { if (imp.path === "os/exec") seenStd.add(`${t.engine}:os/exec`); if (imp.path === "os/signal") seenStd.add(`${t.engine}:os/signal`); continue; }
        if (imp.path === "C") continue;
        stack.push(imp.path);
      }
    }
    const fail = (ip, what, detail) => {
      const p = info.get(ip);
      predicted.push({ engine: t.engine, package: ip, module: p?.module || moduleFor(ip), version: p?.version || gm.require.get(moduleFor(ip)) || null, what, detail });
    };
    for (const ip of reach) {
      const p = info.get(ip);
      if (p.inc.length === 0) { fail(ip, "no-files", `build constraints exclude all Go files in ${ip} for ${t.goos}/${t.goarch}`); continue; }
      // in-package: a name declared only in other platforms' files, used here
      // (a file declaring a local of that name does not count — errs towards "not used")
      for (const n of p.missing) if (p.inc.some((f) => f.code.idents.has(n) && !f.code.locals.has(n))) { fail(ip, "undefined", `${ip}: undefined: ${n} (declared only for other platforms)`); break; }
      // cross-package: alias.Name where Name exists only for other platforms
      for (const f of p.inc) for (const imp of f.imports) {
        const q = info.get(imp.path);
        if (!q || !reach.has(imp.path) || q.inc.length === 0) continue;
        const alias = imp.name && imp.name !== "_" && imp.name !== "." ? imp.name : q.pkgName;
        for (const n of q.missing) if (/^[A-Z]/.test(n) && f.code.selectors.has(`${alias}.${n}`)) { fail(imp.path, "undefined", `${ip}: undefined: ${alias}.${n} (${imp.path} declares it only for other platforms)`); break; }
      }
    }
  }
  for (const k of seenStd) {
    const [engine, pkg] = k.split(":");
    if (pkg === "os/exec") needs.push({ capability: "process.spawn", strength: "soft", why: "imports os/exec", source: "go imports", engines: [engine] });
    if (pkg === "os/signal") needs.push({ capability: "signals", strength: "soft", why: "imports os/signal", source: "go imports", engines: [engine] });
  }
  // One prediction per (engine, module) is enough for the report.
  const uniq = new Map();
  for (const p of predicted) { const k = `${p.engine}|${p.module}`; if (!uniq.has(k)) uniq.set(k, p); }
  return {
    packages, needs, predicted: [...uniq.values()],
    notes: [...notes, `go: examined ${[...pkgs.values()].filter(Boolean).length} packages in ${modules.size} module(s)`],
    complete,
    facts: { goVersion: gm.go, modules: modules.size, packages: pkgs.size },
  };
}
