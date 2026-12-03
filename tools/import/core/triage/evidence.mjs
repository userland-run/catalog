// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Static evidence for the feasibility triage. Everything here reads published
// metadata and source archives; nothing from upstream is executed. Each
// ecosystem extractor is bounded (bytes, files, packages): when a bound is hit
// the evidence is marked incomplete and the triage stays at "plausible" rather
// than guessing. Portable: fetch + WebCrypto + DecompressionStream only.

import { baselineEvidence } from "./index.mjs";

const EXTRACTORS = {};

/** Register an ecosystem extractor: async (resolved, opts) => partial evidence. */
export function registerExtractor(ecosystem, fn) { EXTRACTORS[ecosystem] = fn; }

/**
 * @param {object} resolved   output of resolve()
 * @param {object} opts       { fetchFn, githubToken, limits }
 * @returns evidence for triage()
 */
export async function gatherEvidence(resolved, opts = {}) {
  const ev = baselineEvidence(resolved);
  const fn = EXTRACTORS[resolved.ecosystem];
  if (!fn) { ev.notes.push(`no static analysis for ${resolved.ecosystem} yet: verdicts use the baseline only`); return ev; }
  try {
    const more = await fn(resolved, opts);
    return merge(ev, more);
  } catch (e) {
    ev.notes.push(`static analysis stopped: ${String(e?.message || e).slice(0, 200)} — verdicts use the baseline only`);
    return ev;
  }
}

function merge(a, b) {
  const seen = new Set(a.packages.map((p) => `${p.scope}:${p.name}@${p.version}`));
  return {
    needs: [...a.needs, ...(b.needs || [])],
    packages: [...a.packages, ...(b.packages || []).filter((p) => !seen.has(`${p.scope}:${p.name}@${p.version}`))],
    builtins: [...(a.builtins || []), ...(b.builtins || [])],
    predicted: [...(a.predicted || []), ...(b.predicted || [])],
    apis: [...(a.apis || []), ...(b.apis || [])],
    positive: { ...(a.positive || {}), ...(b.positive || {}) },
    notes: [...a.notes, ...(b.notes || [])],
    complete: !!b.complete,
    ...(b.facts ? { facts: b.facts } : {}),
  };
}
