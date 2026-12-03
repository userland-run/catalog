// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Source references accepted by the import factory, and the one place network
// access is constrained.
//
//   github:<owner>/<repo>[@<tag>]
//   cargo:<crate>[@<version>]
//   go:<module-or-package-path>@<version>
//   npm:<package>[@<version>]          (scoped: npm:@scope/name@1.2.3)
//
// A reference never contains a URL. The factory only ever talks to the fixed
// set of registry hosts below, so there is no user-controlled destination to
// validate — which is how SSRF is excluded rather than filtered.

export class RefError extends Error {
  constructor(message) { super(message); this.name = "RefError"; this.code = "invalid-ref"; }
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,127}$/;
const CRATE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const GO_PATH = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[A-Za-z0-9._~-]+)*$/;
const GO_VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+incompatible)?$/;
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]{0,213}$/;

const bad = (ref, why) => { throw new RefError(`invalid source reference ${JSON.stringify(ref)}: ${why}`); };

/**
 * Parse and validate a source reference.
 * @returns {{type:"github",owner:string,repo:string,ref?:string}
 *          |{type:"cargo",name:string,version?:string}
 *          |{type:"go",path:string,version:string}}
 */
export function parseRef(input) {
  if (typeof input !== "string" || input.length === 0 || input.length > 300) bad(input, "expected a short string");
  if (/[\s\x00-\x1f\\]/.test(input)) bad(input, "whitespace, control characters and backslashes are not allowed");
  const colon = input.indexOf(":");
  if (colon < 0) bad(input, "missing scheme (github:, cargo: or go:)");
  const scheme = input.slice(0, colon);
  const rest = input.slice(colon + 1);
  if (scheme === "npm") {
    // A scoped name starts with '@': the version separator is the last '@' after position 0.
    const at = rest.lastIndexOf("@");
    const name = at > 0 ? rest.slice(0, at) : rest;
    const version = at > 0 ? rest.slice(at + 1) : undefined;
    if (!NPM_NAME.test(name)) bad(input, "bad npm package name");
    if (version !== undefined && !SEMVER.test(version)) bad(input, "npm version must be an exact semver (no ranges or tags)");
    return { type: "npm", name, ...(version ? { version } : {}) };
  }
  const at = rest.lastIndexOf("@");
  const body = at >= 0 ? rest.slice(0, at) : rest;
  const ver = at >= 0 ? rest.slice(at + 1) : undefined;
  if (at >= 0 && !ver) bad(input, "empty version after @");
  if (body.includes("..") || (ver && ver.includes(".."))) bad(input, "'..' is not allowed");

  switch (scheme) {
    case "github": {
      const parts = body.split("/");
      if (parts.length !== 2) bad(input, "expected github:<owner>/<repo>[@<tag>]");
      const [owner, repoRaw] = parts;
      const repo = repoRaw.replace(/\.git$/, "");
      if (!OWNER.test(owner)) bad(input, "bad owner");
      if (!REPO.test(repo) || repo === "." ) bad(input, "bad repository name");
      if (ver !== undefined && !TAG.test(ver)) bad(input, "bad tag");
      return { type: "github", owner, repo, ...(ver ? { ref: ver } : {}) };
    }
    case "cargo": {
      if (!CRATE.test(body)) bad(input, "bad crate name");
      if (ver !== undefined && !SEMVER.test(ver)) bad(input, "crate version must be an exact semver (no ranges)");
      return { type: "cargo", name: body, ...(ver ? { version: ver } : {}) };
    }
    case "go": {
      if (!GO_PATH.test(body)) bad(input, "bad Go module/package path");
      if (ver === undefined) bad(input, "a Go reference needs an exact version (…@vX.Y.Z)");
      if (!GO_VERSION.test(ver)) bad(input, "Go version must be an exact vX.Y.Z");
      return { type: "go", path: body, version: ver };
    }
    default:
      bad(input, `unsupported scheme "${scheme}" (supported: github, cargo, go, npm)`);
  }
}

/** Canonical string form — the dedup identity of a request before resolution. */
export function formatRef(r) {
  switch (r.type) {
    case "github": return `github:${r.owner.toLowerCase()}/${r.repo.toLowerCase()}${r.ref ? `@${r.ref}` : ""}`;
    case "cargo": return `cargo:${r.name}${r.version ? `@${r.version}` : ""}`;
    case "go": return `go:${r.path}@${r.version}`;
    case "npm": return `npm:${r.name}${r.version ? `@${r.version}` : ""}`;
    default: throw new RefError(`unknown ref type ${r.type}`);
  }
}

export const normalizeRef = (input) => formatRef(parseRef(input));

// ---------------------------------------------------------------------------
// Network policy
// ---------------------------------------------------------------------------

/** Hosts a request may be sent to. */
export const API_HOSTS = new Set([
  "api.github.com",
  "crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "registry.npmjs.org",       // packuments and tarballs (registry.npmjs.org/<name>/-/<file>.tgz)
]);

/** Hosts a redirect from an API host may land on (release assets, tarballs). */
export const REDIRECT_HOSTS = new Set([
  ...API_HOSTS,
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "storage.googleapis.com",   // proxy.golang.org serves large module zips from here
]);

export class FetchPolicyError extends Error {
  constructor(message) { super(message); this.name = "FetchPolicyError"; this.code = "fetch-policy"; }
}

function checkUrl(url, allowed) {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new FetchPolicyError(`refusing non-https URL ${u.protocol}//${u.host}`);
  if (u.username || u.password) throw new FetchPolicyError("refusing URL with credentials");
  if (u.port && u.port !== "443") throw new FetchPolicyError(`refusing non-default port ${u.port}`);
  if (!allowed.has(u.hostname)) throw new FetchPolicyError(`host not on the allowlist: ${u.hostname}`);
  return u;
}

/**
 * fetch() restricted to the registry allowlist. Redirects are followed by hand
 * (max 5) and each hop is checked, so a registry cannot bounce the factory to
 * an arbitrary or internal address. Authorization is only ever sent to
 * api.github.com and is dropped on any redirect.
 */
export async function safeFetch(url, { fetchFn = fetch, headers = {}, githubToken, maxRedirects = 5, userAgent = "userland-catalog-import" } = {}) {
  let current = checkUrl(url, API_HOSTS);
  for (let hop = 0; ; hop++) {
    const h = { "user-agent": userAgent, ...headers };
    if (githubToken && hop === 0 && current.hostname === "api.github.com") h.authorization = `Bearer ${githubToken}`;
    const res = await fetchFn(current.href, { headers: h, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new FetchPolicyError(`redirect without location from ${current.host}`);
      if (hop >= maxRedirects) throw new FetchPolicyError("too many redirects");
      current = checkUrl(new URL(loc, current).href, REDIRECT_HOSTS);
      continue;
    }
    return res;
  }
}

/** Read a response body with a hard size cap (protects resolvers from oversized or hostile bodies). */
export async function readCapped(res, maxBytes) {
  const len = Number(res.headers.get("content-length") || 0);
  if (len > maxBytes) throw new FetchPolicyError(`response too large (${len} > ${maxBytes})`);
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new FetchPolicyError(`response too large (${buf.length} > ${maxBytes})`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* */ } throw new FetchPolicyError(`response too large (> ${maxBytes})`); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export async function fetchJson(url, opts = {}) {
  const res = await safeFetch(url, { ...opts, headers: { accept: "application/json", ...(opts.headers || {}) } });
  if (!res.ok) {
    const err = new Error(`${new URL(url).hostname}: HTTP ${res.status} for ${new URL(url).pathname}`);
    err.status = res.status;
    err.code = res.status === 404 ? "not-found" : (res.status === 403 || res.status === 429) ? "rate-limited" : "upstream-error";
    throw err;
  }
  const bytes = await readCapped(res, opts.maxBytes || 4 * 1024 * 1024);
  return JSON.parse(new TextDecoder().decode(bytes));
}
