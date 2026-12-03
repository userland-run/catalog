// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Go build constraints and source facts, read from text only (no toolchain):
// which files a target compiles (file-name suffixes, //go:build, // +build,
// implicit cgo), a file's imports, and its top-level declarations. Mirrors
// go/build's rules closely enough to predict "undefined:" and "build
// constraints exclude all Go files" before anything is compiled.
// Portable: no node: imports.

export const KNOWN_OS = new Set(["aix", "android", "darwin", "dragonfly", "freebsd", "hurd", "illumos", "ios", "js", "linux", "nacl", "netbsd", "openbsd", "plan9", "solaris", "wasip1", "windows", "zos"]);
export const UNIX_OS = new Set(["aix", "android", "darwin", "dragonfly", "freebsd", "hurd", "illumos", "ios", "linux", "netbsd", "openbsd", "solaris"]);
export const KNOWN_ARCH = new Set(["386", "amd64", "amd64p32", "arm", "armbe", "arm64", "arm64be", "loong64", "mips", "mipsle", "mips64", "mips64le", "mips64p32", "mips64p32le", "ppc", "ppc64", "ppc64le", "riscv", "riscv64", "s390", "s390x", "sparc", "sparc64", "wasm"]);

/** The Go targets of the userland.run engines (CGO is always off in the factory). */
export const GO_TARGETS = {
  wasm: { goos: "wasip1", goarch: "wasm" },
  riscv: { goos: "linux", goarch: "riscv64" },
};

/** Tags satisfied when building for a target with the pinned Go (1.27). */
export function goTags({ goos, goarch }, goMinor = 27) {
  const t = new Set([goos, goarch, "gc"]);
  if (UNIX_OS.has(goos)) t.add("unix");
  for (let i = 1; i <= goMinor; i++) t.add(`go1.${i}`);
  return t;
}

/** go/build's file-name rule: name_GOOS.go, name_GOARCH.go, name_GOOS_GOARCH.go. */
export function fileNameOk(file, { goos, goarch }) {
  let name = file.replace(/^.*\//, "").replace(/\.go$/, "");
  const i = name.indexOf("_");
  if (i < 0) return true;
  name = name.slice(i);
  if (name.endsWith("_test")) name = name.slice(0, -5);
  const l = name.split("_");
  const n = l.length;
  if (n >= 2 && KNOWN_OS.has(l[n - 2]) && KNOWN_ARCH.has(l[n - 1])) return osMatch(l[n - 2], goos) && l[n - 1] === goarch;
  if (n >= 1 && KNOWN_OS.has(l[n - 1])) return osMatch(l[n - 1], goos);
  if (n >= 1 && KNOWN_ARCH.has(l[n - 1])) return l[n - 1] === goarch;
  return true;
}
const osMatch = (want, goos) => want === goos || (want === "linux" && goos === "android") || (want === "solaris" && goos === "illumos") || (want === "darwin" && goos === "ios");

/** Does the file name carry an OS or arch constraint at all? */
export function fileNameIsPlatformSpecific(file) {
  return !fileNameOk(file, { goos: "__none__", goarch: "__none__" });
}

// Platforms used to tell "excluded because of the platform" from "excluded
// always" (//go:build ignore generators, cgo-only files, custom tags).
const PROBE_PLATFORMS = [
  ["linux", "amd64"], ["linux", "arm64"], ["linux", "riscv64"], ["darwin", "arm64"], ["darwin", "amd64"], ["windows", "amd64"],
  ["freebsd", "amd64"], ["openbsd", "amd64"], ["netbsd", "amd64"], ["solaris", "amd64"], ["aix", "ppc64"], ["plan9", "amd64"],
  ["js", "wasm"], ["wasip1", "wasm"], ["android", "arm64"], ["ios", "arm64"], ["illumos", "amd64"], ["dragonfly", "amd64"], ["zos", "s390x"],
];

/** Is this excluded file compiled on some other platform (so its declarations are platform variants)? */
export function includedOnSomePlatform(file, src) {
  return factsOnSomePlatform(fileFacts(file, src));
}
const PROBE_TAGS = PROBE_PLATFORMS.map(([goos, goarch]) => [{ goos, goarch }, goTags({ goos, goarch })]);
export function factsOnSomePlatform(ff) {
  return PROBE_TAGS.some(([t, tags]) => factsIncluded(ff, t, tags));
}

/** The header (everything before the package clause): where constraints live. */
function header(src) {
  const m = /^\s*package\s+\w+/m.exec(src);
  return m ? src.slice(0, m.index) : src.slice(0, 4096);
}

/** Evaluate a //go:build expression against a tag set. */
export function evalGoBuild(expr, tags) {
  const toks = expr.match(/\(|\)|!|&&|\|\||[A-Za-z0-9_.]+/g) || [];
  let i = 0;
  const or = () => { let v = and(); while (toks[i] === "||") { i++; const r = and(); v = v || r; } return v; };
  const and = () => { let v = not(); while (toks[i] === "&&") { i++; const r = not(); v = v && r; } return v; };
  const not = () => { if (toks[i] === "!") { i++; return !not(); } return atom(); };
  const atom = () => {
    const t = toks[i++];
    if (t === "(") { const v = or(); i++; return v; }
    return tags.has(t);
  };
  try { const v = or(); return i === toks.length ? v : true; } catch { return true; }
}

/** Legacy // +build lines: lines AND, space-separated terms OR, comma AND, ! NOT. */
function evalPlusBuild(lines, tags) {
  return lines.every((line) => line.trim().split(/\s+/).some((term) => term.split(",").every((x) => (x.startsWith("!") ? !tags.has(x.slice(1)) : tags.has(x)))));
}

/**
 * Everything the analysis needs from a file, computed once: its constraint,
 * imports, package name and top-level declarations. (Source text is only kept
 * for files that compile on an engine target — see codeFacts.)
 */
export function fileFacts(name, src) {
  const h = header(src);
  const gb = /^\/\/go:build\s+(.+)$/m.exec(h)?.[1] || null;
  const plus = gb ? [] : [...h.matchAll(/^\/\/\s*\+build\s+(.+)$/gm)].map((m) => m[1]);
  const imports = importsWithNames(src);
  // Generated files (syscall tables, constants) are large and never the place
  // a platform gap is used from; they are not scanned for references.
  const generated = /^\/\/ Code generated .* DO NOT EDIT\.$/m.test(h);
  return { name, gb, plus, cgo: imports.some((i) => i.path === "C"), imports, pkg: packageName(src), decls: topLevelDecls(src), generated };
}

/** Is a file (by its facts) compiled for the target? */
export function factsIncluded(ff, target, tags = goTags(target)) {
  if (!ff.name.endsWith(".go") || ff.name.endsWith("_test.go")) return false;
  if (!fileNameOk(ff.name, target)) return false;
  if (ff.gb) { if (!evalGoBuild(ff.gb, tags)) return false; }
  else if (ff.plus.length && !evalPlusBuild(ff.plus, tags)) return false;
  // A file that imports "C" needs cgo, which the factory never enables.
  return !ff.cgo;
}

/** Is this file compiled for the target? */
export function fileIncluded(file, src, target, tags = goTags(target)) {
  return factsIncluded(fileFacts(file, src), target, tags);
}

/**
 * Identifier facts of a compiled file, for reference checks without rescanning:
 *   idents     unqualified identifiers used
 *   locals     names declared locally (x :=, var x, parameters, range vars)
 *   selectors  "alias.Name" pairs
 */
export function codeFacts(src) {
  const code = stripLiterals(src);
  const idents = new Set(); const selectors = new Set(); const locals = new Set();
  for (const m of code.matchAll(/(?<![\w.])([A-Za-z_]\w*)/g)) idents.add(m[1]);
  for (const m of code.matchAll(/(?<![\w.])([A-Za-z_]\w*)\.([A-Z]\w*)/g)) selectors.add(`${m[1]}.${m[2]}`);
  for (const m of code.matchAll(/((?:[A-Za-z_]\w*\s*,\s*)*[A-Za-z_]\w*)\s*:=/g)) for (const n of m[1].split(/\s*,\s*/)) locals.add(n);
  for (const m of code.matchAll(/\b(?:var|const)\s+([A-Za-z_]\w*)/g)) locals.add(m[1]);
  for (const m of code.matchAll(/[(,]\s*([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s+[*[\]\w.]/g)) locals.add(m[1]);
  for (const m of code.matchAll(/^\s+([A-Za-z_]\w*)\s+[*[\]\w.]/gm)) locals.add(m[1]); // struct fields
  return { idents, locals, selectors };
}

/** Package name from the package clause. */
export const packageName = (src) => (/^\s*package\s+(\w+)/m.exec(src) || [])[1] || null;

/** Import paths of a file (with their local names). */
export function importsWithNames(src) {
  const out = [];
  const body = stripComments(src);
  const re = /^\s*import\s*(?:\(([\s\S]*?)\)|((?:[\w.]+\s+)?"[^"]+"))/gm;
  let m;
  while ((m = re.exec(body))) {
    const block = m[1] ?? m[2];
    for (const line of block.split("\n")) {
      const x = /^\s*([\w.]+)?\s*"([^"]+)"/.exec(line);
      if (x) out.push({ name: x[1] || null, path: x[2] });
    }
  }
  return out;
}
export const importsOf = (src) => importsWithNames(src).map((x) => x.path);

/** Top-level declared names (funcs, types, vars, consts). Methods are not included. */
export function topLevelDecls(src) {
  const s = stripComments(src);
  const names = new Set();
  for (const m of s.matchAll(/^func\s+([A-Za-z_]\w*)\s*[[(]/gm)) names.add(m[1]);
  for (const m of s.matchAll(/^(?:type|var|const)\s+([A-Za-z_]\w*)\b/gm)) names.add(m[1]);
  for (const m of s.matchAll(/^(?:type|var|const)\s*\(([\s\S]*?)^\)/gm)) {
    for (const line of m[1].split("\n")) {
      const x = /^\t([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(?:\s|$)/.exec(line);
      if (x) for (const n of x[1].split(/\s*,\s*/)) names.add(n);
    }
  }
  // init and main may repeat per file and are never referenced by name.
  for (const n of ["_", "init", "main"]) names.delete(n);
  return names;
}

/** Source with comments and string/rune literals blanked (for reference scans). */
export function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (c) => (/^\/\/go:build|^\/\/\s*\+build/.test(c) ? c : ""))
    .replace(/`[^`]*`/g, (c) => c.replace(/[^\n]/g, " "));
}
/** Code only: no comments (build lines included), no string/rune literals. */
export function stripLiterals(src) {
  return stripComments(src).replace(/^\/\/[^\n]*/gm, "").replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
}

/**
 * Is the package-level `name` used (unqualified) in this source? A file that
 * declares a local of the same name (x :=, var x, a parameter, a range
 * variable, a struct field) is not counted: the reference may be the local.
 * Errs towards "not used" — a false prediction costs an app, a missed one only
 * a build.
 */
export function usesName(src, name) {
  const code = stripLiterals(src);
  const n = name.replace(/[$]/g, "\\$");
  const local = new RegExp(
    `(?<![\\w.])${n}\\s*(?:,\\s*[\\w]+\\s*)*:=|,\\s*${n}\\s*(?:,\\s*\\w+\\s*)*:=|\\bvar\\s+${n}\\b|\\bconst\\s+${n}\\b|` +
    `[(,]\\s*${n}(?:\\s*,\\s*\\w+)*\\s+[*\\[\\]\\w.]|\\bfor\\s+(?:\\w+\\s*,\\s*)?${n}\\b|^\\s+${n}\\s+[*\\[\\]\\w.]`, "m");
  if (local.test(code)) return false;
  return new RegExp(`(?<![\\w.])${n}\\b`).test(code);
}

/** Is `alias.Name` used in this source? */
export function usesQualified(src, alias, name) {
  return new RegExp(`(?<![\\w.])${alias}\\.${name}\\b`).test(stripLiterals(src));
}
