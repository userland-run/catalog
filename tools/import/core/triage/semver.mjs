// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Minimal semver for npm dependency ranges: exact, ^, ~, comparators, x-ranges,
// hyphen ranges and ||. Prereleases match only when the range names a
// prerelease on the same major.minor.patch (npm's rule). Portable.

export function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v).trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] } : null;
}

export function compare(a, b) {
  for (const k of ["major", "minor", "patch"]) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny && +x !== +y) return +x < +y ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// A partial version ("1", "1.2", "1.x", "*") → { major?, minor?, patch?, pre }
function partial(s) {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  const n = (x) => (x === undefined || /^[xX*]$/.test(x) ? undefined : +x);
  return { major: n(m[1]), minor: n(m[2]), patch: n(m[3]), pre: m[4] ? m[4].split(".") : [] };
}
const V = (major, minor, patch, pre = []) => ({ major, minor, patch, pre });

/** A comparator set (AND) → [{op, v}] */
function comparators(set) {
  const out = [];
  const hy = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(set);
  if (hy) {
    const a = partial(hy[1]), b = partial(hy[2]);
    if (!a || !b) return null;
    out.push({ op: ">=", v: V(a.major ?? 0, a.minor ?? 0, a.patch ?? 0, a.pre) });
    if (b.major === undefined) return out;
    if (b.minor === undefined) out.push({ op: "<", v: V(b.major + 1, 0, 0) });
    else if (b.patch === undefined) out.push({ op: "<", v: V(b.major, b.minor + 1, 0) });
    else out.push({ op: "<=", v: V(b.major, b.minor, b.patch, b.pre) });
    return out;
  }
  for (const tok of set.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(\^|~>?|>=|<=|>|<|=)?\s*(.+)$/.exec(tok);
    const op = m[1] || "", p = partial(m[2]);
    if (!p) return null;
    const { major: M, minor: m2, patch: P, pre } = p;
    if (M === undefined) { if (op === "<" || op === ">") out.push({ op: "<", v: V(0, 0, 0) }); continue; } // * matches all ("<*"/">*" match none)
    if (op === "^") {
      out.push({ op: ">=", v: V(M, m2 ?? 0, P ?? 0, pre) });
      if (M > 0 || m2 === undefined) out.push({ op: "<", v: V(M + 1, 0, 0) });
      else if (m2 > 0 || P === undefined) out.push({ op: "<", v: V(0, m2 + 1, 0) });
      else out.push({ op: "<", v: V(0, 0, P + 1) });
    } else if (op === "~" || op === "~>") {
      out.push({ op: ">=", v: V(M, m2 ?? 0, P ?? 0, pre) });
      out.push({ op: "<", v: m2 === undefined ? V(M + 1, 0, 0) : V(M, m2 + 1, 0) });
    } else if (op === "" || op === "=") {
      if (m2 === undefined) { out.push({ op: ">=", v: V(M, 0, 0) }, { op: "<", v: V(M + 1, 0, 0) }); }
      else if (P === undefined) { out.push({ op: ">=", v: V(M, m2, 0) }, { op: "<", v: V(M, m2 + 1, 0) }); }
      else out.push({ op: "=", v: V(M, m2, P, pre) });
    } else {
      // >, >=, <, <= with partial versions
      if (op === ">") out.push(m2 === undefined ? { op: ">=", v: V(M + 1, 0, 0) } : P === undefined ? { op: ">=", v: V(M, m2 + 1, 0) } : { op: ">", v: V(M, m2, P, pre) });
      else if (op === ">=") out.push({ op: ">=", v: V(M, m2 ?? 0, P ?? 0, pre) });
      else if (op === "<") out.push({ op: "<", v: V(M, m2 ?? 0, P ?? 0, pre) });
      else if (op === "<=") out.push(m2 === undefined ? { op: "<", v: V(M + 1, 0, 0) } : P === undefined ? { op: "<", v: V(M, m2 + 1, 0) } : { op: "<=", v: V(M, m2, P, pre) });
    }
  }
  return out;
}

function testSet(cmps, v) {
  for (const { op, v: c } of cmps) {
    const r = compare(v, c);
    if ((op === "=" && r !== 0) || (op === ">" && r <= 0) || (op === ">=" && r < 0) || (op === "<" && r >= 0) || (op === "<=" && r > 0)) return false;
  }
  if (v.pre.length) {
    // A prerelease matches only if some comparator names a prerelease of the same tuple.
    return cmps.some(({ v: c }) => c.pre.length && c.major === v.major && c.minor === v.minor && c.patch === v.patch);
  }
  return true;
}

/** Does `version` satisfy the npm `range`? Unparseable ranges never match. */
export function satisfies(version, range) {
  const v = parse(version);
  if (!v) return false;
  const r = String(range ?? "").trim() || "*";
  if (r === "*" || r === "latest" || r === "x") return v.pre.length === 0;
  return r.split("||").some((set) => { const c = comparators(set); return !!c && testSet(c, v); });
}

/** Highest version satisfying the range (npm prefers dist-tags.latest when it satisfies). */
export function maxSatisfying(versions, range, latest = null) {
  if (latest && satisfies(latest, range)) return latest;
  let best = null, bv = null;
  for (const s of versions) {
    if (!satisfies(s, range)) continue;
    const v = parse(s);
    if (!bv || compare(v, bv) > 0) { best = s; bv = v; }
  }
  return best;
}
