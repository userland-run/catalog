// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Source resolution: a mutable request ("fd at tag v10.2.0") becomes immutable
// inputs (commit sha / archive sha256), plus the metadata the planner needs.
// Nothing here executes upstream code, and everything fetched is treated as
// untrusted data. Portable (fetch + WebCrypto only).
//
// Resolved shape:
//   { ecosystem: "rust"|"go", name, version, license, repository,
//     source: {kind:"git", repo, tag, commit}
//           | {kind:"crate", name, version, url, sha256}
//           | {kind:"gomod", module, version, url, sha256, h1},
//     bins?: string[], goPackage?: string, goModule?: string,
//     prebuilt: [{name, url, sha256, size}], notes: string[] }

import { fetchJson, safeFetch, readCapped, formatRef } from "./ref.mjs";
import { sha256Hex, isSha1 } from "./canonical.mjs";

export class ResolveError extends Error {
  constructor(code, message) { super(message); this.name = "ResolveError"; this.code = code; }
}

const GH = "https://api.github.com";
const stripV = (v) => v.replace(/^v(?=\d)/, "");
const spdx = (s) => (s && s !== "NOASSERTION" ? s : null);

async function ghJson(path, opts) {
  try {
    return await fetchJson(`${GH}${path}`, { ...opts, headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
  } catch (e) {
    if (e.code === "rate-limited") throw new ResolveError("rate-limited", "GitHub API rate limit reached — set GITHUB_TOKEN");
    throw e;
  }
}

async function ghText(path, accept, opts) {
  const res = await safeFetch(`${GH}${path}`, { ...opts, headers: { accept } });
  if (res.status === 404) return null;
  if (!res.ok) throw new ResolveError(res.status === 403 || res.status === 429 ? "rate-limited" : "upstream-error", `GitHub: HTTP ${res.status} for ${path}`);
  return new TextDecoder().decode(await readCapped(res, 1024 * 1024));
}

// Release assets that could be a ready-made static RISC-V binary. Only the name
// is used to shortlist; the bytes are validated like any other candidate.
const PREBUILT_NAME = /riscv64/i;
const PREBUILT_LIBC = /musl|static/i;
const PREBUILT_SKIP = /\.(sha256|sha512|sig|asc|pem|sbom|json|txt|deb|rpm|apk)$/i;

export async function resolveGithub(ref, opts = {}) {
  const { owner, repo } = ref;
  let info;
  try { info = await ghJson(`/repos/${owner}/${repo}`, opts); }
  catch (e) { if (e.code === "not-found") throw new ResolveError("not-found", `repository ${owner}/${repo} not found`); throw e; }
  const notes = [];
  if (info.archived) notes.push("upstream repository is archived");
  if (info.fork) notes.push("upstream repository is a fork");

  let tag = ref.ref;
  if (!tag) {
    try { tag = (await ghJson(`/repos/${owner}/${repo}/releases/latest`, opts)).tag_name; }
    catch (e) { if (e.code === "not-found") throw new ResolveError("no-release", `${owner}/${repo} has no published release — pass an explicit tag`); throw e; }
  }
  // Only tags are accepted: a branch is mutable and a bare commit cannot be
  // fetched by clone_pinned (git clone --branch).
  try { await ghJson(`/repos/${owner}/${repo}/git/ref/tags/${encodeURIComponent(tag).replace(/%2F/g, "/")}`, opts); }
  catch (e) { if (e.code === "not-found") throw new ResolveError("not-a-tag", `${tag} is not a tag in ${owner}/${repo} (branches and bare commits are not accepted)`); throw e; }
  const commit = (await ghText(`/repos/${owner}/${repo}/commits/${encodeURIComponent(tag)}`, "application/vnd.github.sha", opts) || "").trim();
  if (!isSha1(commit)) throw new ResolveError("upstream-error", `could not resolve ${owner}/${repo}@${tag} to a commit`);

  const root = await ghJson(`/repos/${owner}/${repo}/contents/?ref=${commit}`, opts);
  const names = new Set((Array.isArray(root) ? root : []).map((e) => e.name));
  const repository = `https://github.com/${info.full_name}`;
  const base = {
    name: info.name.toLowerCase(),
    version: stripV(tag.replace(/^[a-z]+-(?=\d)/i, "")),
    license: spdx(info.license?.spdx_id),
    repository,
    source: { kind: "git", repo: repository, tag, commit },
    notes,
  };

  let ecosystem;
  const extra = {};
  if (names.has("Cargo.toml")) {
    ecosystem = "rust";
    // Binary names from the root manifest, read as text (never executed):
    // explicit [[bin]] tables, else the package name when src/main.rs is the
    // conventional entry. A pure workspace root yields nothing — the operator
    // then names the binary with --bin.
    const manifest = await ghText(`/repos/${owner}/${repo}/contents/Cargo.toml?ref=${commit}`, "application/vnd.github.raw", opts);
    if (manifest) {
      const bins = [...manifest.matchAll(/^\[\[bin\]\][^\[]*?^name\s*=\s*"([A-Za-z0-9._+-]+)"/gms)].map((m) => m[1]);
      const pkg = /^\[package\][^\[]*?^name\s*=\s*"([A-Za-z0-9._+-]+)"/ms.exec(manifest);
      if (bins.length) extra.bins = [...new Set(bins)];
      else if (pkg) extra.bins = [pkg[1]];
    }
  }
  else if (names.has("go.mod")) {
    ecosystem = "go";
    const gomod = await ghText(`/repos/${owner}/${repo}/contents/go.mod?ref=${commit}`, "application/vnd.github.raw", opts);
    const m = gomod && /^module\s+(\S+)/m.exec(gomod);
    if (m) extra.goModule = m[1];
  } else {
    const hints = ["CMakeLists.txt", "configure.ac", "Makefile", "meson.build", "package.json", "build.zig"].filter((f) => names.has(f));
    throw new ResolveError("unsupported-build-system", `${owner}/${repo}@${tag} has no Cargo.toml or go.mod at its root` + (hints.length ? ` (found ${hints.join(", ")}; C/C++, JS and Zig sources are not handled by this version)` : ""));
  }

  // Binary-first: shortlist release assets by name.
  const prebuilt = [];
  try {
    const rel = await ghJson(`/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, opts);
    for (const a of rel.assets || []) {
      if (!PREBUILT_NAME.test(a.name) || !PREBUILT_LIBC.test(a.name) || PREBUILT_SKIP.test(a.name)) continue;
      const digest = typeof a.digest === "string" && a.digest.startsWith("sha256:") ? a.digest.slice(7) : null;
      prebuilt.push({ name: a.name, url: a.browser_download_url, sha256: digest, size: a.size });
    }
  } catch (e) { if (e.code !== "not-found") throw e; }

  return { ecosystem, ...base, ...extra, prebuilt };
}

export async function resolveCargo(ref, opts = {}) {
  const api = "https://crates.io/api/v1/crates";
  let crate;
  try { crate = await fetchJson(`${api}/${ref.name}`, opts); }
  catch (e) { if (e.code === "not-found") throw new ResolveError("not-found", `crate ${ref.name} not found on crates.io`); throw e; }
  const version = ref.version || crate.crate?.max_stable_version || crate.crate?.max_version;
  if (!version) throw new ResolveError("no-release", `crate ${ref.name} has no published version`);
  let v;
  try { v = (await fetchJson(`${api}/${ref.name}/${version}`, opts)).version; }
  catch (e) { if (e.code === "not-found") throw new ResolveError("not-found", `crate ${ref.name} has no version ${version}`); throw e; }
  if (!/^[0-9a-f]{64}$/.test(v.checksum || "")) throw new ResolveError("upstream-error", `crates.io returned no checksum for ${ref.name}@${version}`);
  const notes = [];
  if (v.yanked) notes.push("this crate version is yanked");
  const bins = Array.isArray(v.bin_names) ? v.bin_names.filter((b) => typeof b === "string") : [];
  if (bins.length === 0) throw new ResolveError("no-binary", `crate ${ref.name}@${version} declares no binary target (library-only crate)`);
  return {
    ecosystem: "rust",
    name: (bins.includes(ref.name) ? ref.name : bins[0]).toLowerCase(),
    version,
    license: spdx(v.license),
    repository: crate.crate?.repository || null,
    source: {
      kind: "crate", name: v.crate, version,
      url: `https://static.crates.io/crates/${v.crate}/${v.crate}-${version}.crate`,
      sha256: v.checksum,
    },
    bins,
    rustVersion: v.rust_version || null,
    prebuilt: [],
    notes,
  };
}

// Go module proxy path escaping: an uppercase letter becomes "!" + lowercase.
const goEscape = (s) => s.replace(/[A-Z]/g, (c) => "!" + c.toLowerCase());

export async function resolveGo(ref, opts = {}) {
  const proxy = "https://proxy.golang.org";
  const segs = ref.path.split("/");
  let module = null, infoDoc = null;
  // The reference may name a package inside a module: probe from the longest
  // prefix down, the same way the go command locates a module.
  for (let n = segs.length; n >= 1 && !module; n--) {
    const cand = segs.slice(0, n).join("/");
    try {
      infoDoc = await fetchJson(`${proxy}/${goEscape(cand)}/@v/${ref.version}.info`, opts);
      module = cand;
    } catch (e) {
      if (e.code === "not-found" || e.status === 410) continue;
      throw e;
    }
  }
  if (!module) throw new ResolveError("not-found", `no Go module found for ${ref.path}@${ref.version} on proxy.golang.org`);
  const sub = ref.path.slice(module.length).replace(/^\//, "");
  const goPackage = sub ? `./${sub}` : ".";

  const url = `${proxy}/${goEscape(module)}/@v/${ref.version}.zip`;
  const res = await safeFetch(url, opts);
  if (!res.ok) throw new ResolveError("upstream-error", `proxy.golang.org: HTTP ${res.status} for the module zip`);
  const sha256 = await sha256Hex(await readCapped(res, opts.maxSourceBytes || 128 * 1024 * 1024));

  // Checksum database entry (h1: directory hash) — recorded in the lock so the
  // zip's sha256 can be cross-checked against the public transparency log.
  let h1 = null;
  try {
    const lr = await safeFetch(`https://sum.golang.org/lookup/${goEscape(module)}@${ref.version}`, opts);
    if (lr.ok) {
      const text = new TextDecoder().decode(await readCapped(lr, 64 * 1024));
      const m = new RegExp(`^${module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${ref.version.replace(/[.+]/g, "\\$&")} (h1:\\S+)$`, "m").exec(text);
      if (m) h1 = m[1];
    }
  } catch { /* the sumdb is a cross-check, not a dependency */ }

  // Licence: only knowable from the origin repository when it is on GitHub.
  let license = null, repository = null;
  const origin = infoDoc?.Origin?.URL || (module.startsWith("github.com/") ? `https://${module.split("/").slice(0, 3).join("/")}` : null);
  const gh = origin && /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(origin);
  if (gh) {
    repository = `https://github.com/${gh[1]}/${gh[2]}`;
    try { license = spdx((await ghJson(`/repos/${gh[1]}/${gh[2]}`, opts)).license?.spdx_id); } catch { /* unknown */ }
  } else if (origin) repository = origin;

  const last = (sub ? sub.split("/") : module.split("/")).filter((s) => !/^v\d+$/.test(s)).pop();
  return {
    ecosystem: "go",
    name: last.toLowerCase(),
    version: stripV(ref.version).replace(/\+incompatible$/, ""),
    license,
    repository,
    source: { kind: "gomod", module, version: ref.version, url, sha256, h1 },
    goModule: module,
    goPackage,
    prebuilt: [],
    notes: h1 ? [] : ["no checksum-database entry found for this module version"],
  };
}

// ---------------------------------------------------------------------------
// npm
// ---------------------------------------------------------------------------

export const NPM = "https://registry.npmjs.org";
/** Registry path of a (possibly scoped) package name. */
export const npmPath = (name) => name.replace("/", "%2f");
/** "sha512-<base64>" → hex, or null. */
export function integrityHex(integrity) {
  const m = /^sha512-([A-Za-z0-9+/=]+)$/.exec(integrity || "");
  if (!m) return null;
  const bin = atob(m[1]);
  return Array.from(bin, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

export async function resolveNpm(ref, opts = {}) {
  let doc;
  try { doc = await fetchJson(`${NPM}/${npmPath(ref.name)}/${ref.version || "latest"}`, { ...opts, maxBytes: 4 * 1024 * 1024 }); }
  catch (e) { if (e.code === "not-found") throw new ResolveError("not-found", `npm package ${ref.name}${ref.version ? `@${ref.version}` : ""} not found`); throw e; }
  const version = doc.version;
  const sha512 = integrityHex(doc.dist?.integrity);
  if (!sha512) throw new ResolveError("upstream-error", `npm returned no sha512 integrity for ${ref.name}@${version}`);
  const bin = typeof doc.bin === "string" ? { [ref.name.replace(/^@[^/]+\//, "")]: doc.bin } : doc.bin || {};
  const bins = Object.keys(bin);
  if (bins.length === 0) throw new ResolveError("no-binary", `${ref.name}@${version} declares no "bin": it is a library, not a command-line app`);
  const scripts = doc.scripts || {};
  const repo = typeof doc.repository === "string" ? doc.repository : doc.repository?.url || null;
  return {
    ecosystem: "npm",
    name: (bins.includes(ref.name.replace(/^@[^/]+\//, "")) ? ref.name.replace(/^@[^/]+\//, "") : bins[0]).toLowerCase().replace(/[^a-z0-9._-]/g, "-"),
    version,
    license: typeof doc.license === "string" ? doc.license : doc.license?.type || null,
    repository: repo ? repo.replace(/^git\+/, "").replace(/\.git$/, "") : null,
    source: { kind: "npm", name: ref.name, version, url: doc.dist.tarball, integrity: doc.dist.integrity, sha512 },
    bins,
    npm: {
      bin,
      type: doc.type || "commonjs",
      engines: doc.engines || null,
      dependencies: doc.dependencies || {},
      optionalDependencies: doc.optionalDependencies || {},
      hasInstallScript: !!(scripts.preinstall || scripts.install || scripts.postinstall || doc.gypfile),
    },
    prebuilt: [],
    notes: doc.deprecated ? [`deprecated upstream: ${String(doc.deprecated).slice(0, 200)}`] : [],
  };
}

/** Resolve a parsed reference. `opts`: { fetchFn, githubToken }. */
export async function resolve(ref, opts = {}) {
  const requested = formatRef(ref);
  let r;
  if (ref.type === "github") r = await resolveGithub(ref, opts);
  else if (ref.type === "cargo") r = await resolveCargo(ref, opts);
  else if (ref.type === "go") r = await resolveGo(ref, opts);
  else if (ref.type === "npm") r = await resolveNpm(ref, opts);
  else throw new ResolveError("invalid-ref", `unsupported reference type ${ref.type}`);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(r.name)) throw new ResolveError("invalid-name", `derived app name ${JSON.stringify(r.name)} is not a valid recipe name`);
  return { requested, ...r };
}
