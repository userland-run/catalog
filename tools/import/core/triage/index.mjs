// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Feasibility triage (ADR-0018): decide, per userland.run engine, whether an
// app can run there — BEFORE any container starts. Inputs are static evidence
// gathered without executing upstream code (evidence.mjs), the engine profiles
// for the pinned runtime (engines/profiles.mjs) and the knowledge base
// (knowledge/rules.mjs plus rules learned from earlier failures).
//
// Verdicts, worst first:
//   impossible  the engine lacks something the app needs
//   blocked     a knowledge rule says it fails (with evidence)
//   risky       it should build, but a capability the app uses is limited
//   plausible   no evidence either way
//   likely      positive evidence (e.g. an earlier version qualified there)
// Only `impossible` and `blocked` stop a build; everything else is tried in
// verdict and cost order, one engine at a time (plan.mjs).
//
// Deterministic and portable: no node: imports, no clock, no network.

import { ENGINES_BY_ECOSYSTEM, CAPABILITIES } from "../../engines/profiles.mjs";
import { RULES, versionMatches } from "../../knowledge/rules.mjs";
import { hashCanonical } from "../canonical.mjs";

/** Digest of what the triage knows (the profiles in use + the rules): part of the import key. */
export async function knowledgeDigest(profiles, rules = RULES) {
  return hashCanonical({ profiles: Object.values(profiles).map((p) => ({ engine: p.engine, runtime: p.runtime, version: p.version, caps: p.caps, builtins: p.builtins || null })), rules });
}

export const VERDICTS = ["impossible", "blocked", "risky", "plausible", "likely"];
const rank = (v) => VERDICTS.indexOf(v);
const worst = (a, b) => (rank(a) <= rank(b) ? a : b);

/** Engine id → build target (compiled ecosystems). */
export const ENGINE_TARGET = { riscv: "riscv64gc-linux-musl", wasm: "wasm32-wasip1" };
export const TARGET_ENGINE = Object.fromEntries(Object.entries(ENGINE_TARGET).map(([e, t]) => [t, e]));

/**
 * @param {object} input
 *   resolved    output of resolve()
 *   evidence    { needs: [{capability, strength: "hard"|"soft", why, source}],
 *                 packages: [{name, version, scope: "app"|"dependency", engines?: string[]}],
 *                 builtins?: [{name, strength, source}],          (npm)
 *                 positive?: { [engine]: string },               (why "likely")
 *                 notes: string[], complete: boolean }
 *   profiles    engine → profile (profilesFor(runtime))
 *   rules       knowledge rules (default: RULES)
 *   learned     exact-match rules learned from failures [{engine, package, version, reason, evidence}]
 * @returns {{ ecosystem, engines: Verdict[], notes: string[] }}
 *   Verdict = { engine, target?, verdict, reasons: [{code, detail, capability?, rule?, source?}], unblockedBy: [] }
 */
export function triage({ resolved, evidence, profiles, rules = RULES, learned = [] }) {
  const eco = resolved.ecosystem;
  const engines = ENGINES_BY_ECOSYSTEM[eco] || [];
  const ev = { needs: [], packages: [], builtins: [], predicted: [], positive: {}, notes: [], complete: false, ...evidence };
  const out = [];

  for (const engine of engines) {
    const profile = profiles[engine];
    const reasons = [];
    const unblockedBy = [];
    let verdict = "plausible";
    const add = (v, reason, unblock) => {
      verdict = worst(verdict, v);
      reasons.push(reason);
      if (unblock && !unblockedBy.some((u) => JSON.stringify(u) === JSON.stringify(unblock))) unblockedBy.push(unblock);
    };

    if (!profile) {
      add("plausible", { code: "no-profile", detail: `no ${engine} profile for the pinned runtime; nothing is known about it` });
    } else {
      // 1. Capabilities the app needs vs what the engine provides.
      for (const need of ev.needs) {
        if (need.engines && !need.engines.includes(engine)) continue;
        const cap = profile.caps?.[need.capability];
        if (!cap) continue; // the profile does not speak about it: no claim either way
        if (cap.status === "missing") {
          const v = need.strength === "hard" ? (cap.basis === "policy" ? "blocked" : "impossible") : "risky";
          add(v, { code: "capability-missing", capability: need.capability, detail: `${need.why}; ${engine}: ${cap.detail}`, source: need.source },
            cap.basis === "policy" ? { kind: "policy", detail: cap.detail } : { kind: "nano", capability: need.capability, detail: CAPABILITIES[need.capability] || need.capability });
        } else if (cap.status === "limited") {
          add("risky", { code: "capability-limited", capability: need.capability, detail: `${need.why}; ${engine}: ${cap.detail}`, source: need.source });
        }
      }
      // 2. Node built-ins (npm apps). On an engine with no Node APIs at all
      //    (boa) they are summarized in one reason.
      const bs = ev.builtins || [];
      if (bs.length && profile.builtins?.all === "missing") {
        const hard = bs.some((b) => b.strength === "hard");
        add(hard ? "impossible" : "risky", { code: "builtin-missing", detail: `uses ${bs.length} Node built-in module(s) (${bs.slice(0, 6).map((b) => b.name).join(", ")}${bs.length > 6 ? ", …" : ""}); ${engine}: no Node APIs` });
      } else for (const b of bs) {
        const st = builtinOn(profile, b.name);
        if (st === "missing") add(b.strength === "hard" ? "impossible" : "risky",
          { code: "builtin-missing", capability: `node.builtin:${b.name}`, detail: `uses node:${b.name}${b.source ? ` (${b.source})` : ""}; ${engine}: ${missingDetail(profile, b.name)}` },
          { kind: "nano", capability: `node.builtin:${b.name}`, detail: `node:${b.name} on ${engine}` });
        else if (st === "limited") add("risky", { code: "builtin-limited", capability: `node.builtin:${b.name}`, detail: `uses node:${b.name}; ${engine}: ${profile.builtins.limited[b.name.replace(/^node:/, "")]}` });
      }
      // 2b. Individual functions of supported modules the engine lacks.
      for (const a of ev.apis || []) {
        const why = profile.apis?.missing?.[a.api];
        if (!why) continue;
        add(a.strength === "hard" ? "impossible" : "risky",
          { code: "api-missing", capability: `node.api:${a.api}`, detail: `calls ${a.api}${a.source ? ` (${a.source})` : ""}; ${engine}: ${why}` },
          { kind: "nano", capability: `node.api:${a.api}`, detail: `${a.api} on ${engine}` });
      }
      // 3. Engine-wide requirements a profile states for an ecosystem.
      if (profile.caps?.["cli-contract"]?.status === "missing")
        add("blocked", { code: "no-cli-contract", detail: profile.caps["cli-contract"].detail }, { kind: "policy", detail: "an ADR defining the boa-app CLI contract" });
    }

    // 4. Build failures predicted from source (e.g. a dependency with no code
    //    for this target). A prediction, so `blocked`, not `impossible`.
    for (const p of ev.predicted || []) {
      if (p.engine !== engine) continue;
      add("blocked", { code: "predicted-build-failure", detail: p.detail, source: p.module ? `${p.module}@${p.version}` : undefined },
        p.module ? { kind: "dependency", detail: `a version of ${p.module} with code for this target` } : null);
    }
    // 5. Knowledge rules (reviewed) — the app itself or anything in its graph.
    for (const r of rules) {
      if (r.ecosystem !== eco || r.engine !== engine) continue;
      const hit = ev.packages.find((p) => p.name === r.package
        && (r.scope === "dependency" || p.scope === "app")
        && versionMatches(r.versions, p.version)
        && (!r.targetCfg || !p.engines || p.engines.includes(engine)));
      if (!hit) continue;
      add(r.effect, { code: "known-issue", rule: r.id, detail: `${hit.scope === "app" ? "" : `${r.package}@${hit.version}: `}${r.reason}`, source: r.evidence?.[0]?.app }, r.unblockedBy);
    }
    // 6. Learned rules: exact app version × engine (toolchain/runtime checked by the caller).
    for (const l of learned) {
      if (l.engine !== engine || l.package !== resolved.name || String(l.version) !== String(resolved.version)) continue;
      add("blocked", { code: "failed-before", detail: l.reason, source: l.evidence }, l.unblockedBy || null);
    }

    if (verdict === "plausible" && ev.positive?.[engine]) {
      verdict = "likely";
      reasons.push({ code: "positive-evidence", detail: ev.positive[engine] });
    }
    out.push({ engine, ...(ENGINE_TARGET[engine] ? { target: ENGINE_TARGET[engine] } : {}), verdict, reasons, unblockedBy });
  }
  return { ecosystem: eco, engines: out, notes: ev.notes || [], evidenceComplete: !!ev.complete };
}

function builtinOn(profile, name) {
  const b = profile.builtins;
  if (!b) return "unknown";
  if (b.all) return b.all;
  const m = name.replace(/^node:/, "");
  if (b.ok?.includes(m)) return "ok";
  if (b.limited && m in b.limited) return "limited";
  if (b.missing && m in b.missing) return "missing";
  return "unknown";
}
const missingDetail = (profile, name) => profile.builtins?.missing?.[name.replace(/^node:/, "")] || "not available";

/**
 * Order the viable engines: an engine with positive evidence (likely) first,
 * then the ecosystem's cost order — cheapest first, as decided for unknowns.
 * A risk is reported but does not reorder: it is a reason to look, not a
 * prediction. Impossible and blocked engines are returned separately, as skips.
 */
export function orderEngines(result) {
  const viable = result.engines.filter((e) => rank(e.verdict) >= rank("risky"));
  const cost = ENGINES_BY_ECOSYSTEM[result.ecosystem] || [];
  const likely = (e) => (e.verdict === "likely" ? 0 : 1);
  viable.sort((a, b) => (likely(a) - likely(b)) || (cost.indexOf(a.engine) - cost.indexOf(b.engine)));
  const skipped = result.engines.filter((e) => rank(e.verdict) < rank("risky"));
  return { viable, skipped };
}

/** One line per engine, for CLI output and logs. */
export function summarize(result) {
  return result.engines.map((e) => `${e.engine.padEnd(10)} ${e.verdict.padEnd(10)} ${e.reasons.map((r) => r.detail).join("; ") || "no evidence against it"}`);
}

/**
 * Baseline evidence that needs nothing beyond resolve(): the app itself as a
 * package (so app-scoped rules match) and what its language runtime needs.
 */
export function baselineEvidence(resolved) {
  const eco = resolved.ecosystem;
  const app = eco === "go"
    ? { name: resolved.goModule || resolved.source?.module, version: resolved.source?.version || resolved.version, scope: "app" }
    : { name: resolved.source?.name || resolved.name, version: resolved.version, scope: "app" };
  const needs = [];
  if (eco === "go") {
    needs.push({ capability: "mmap.reserve-large", strength: "hard", why: "the Go runtime reserves a large heap arena at start-up", source: "go runtime" });
  }
  return { needs, packages: [app], builtins: [], positive: {}, notes: [], complete: false };
}
