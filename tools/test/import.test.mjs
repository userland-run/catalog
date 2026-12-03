// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Unit tests for the import factory (tools/import) — pure units, no network,
// no wasm runtime, no Docker. Run through tools/test/run.mjs (`npm test`).

import { parseToml } from "../lib/toml.mjs";
import { quarantineOf } from "../lib/quarantine.mjs";
import { canonicalize, sha256hex } from "../lib/manifest.mjs";
import { parseRef, normalizeRef, safeFetch, FetchPolicyError } from "../import/core/ref.mjs";
import * as ccanon from "../import/core/canonical.mjs";
import { getPolicy, classifyLicense } from "../import/core/policy.mjs";
import { plan, normalizeTests, choosePrimary } from "../import/core/plan.mjs";
import * as T from "../import/core/templates.mjs";
import * as L from "../import/core/lock.mjs";
import * as R from "../import/core/report.mjs";
import { gate } from "../gate.mjs";
import { validateElf, validateWasm } from "../import/node/validate.mjs";
import { referenceProblem } from "../import/node/qualify.mjs";
import { validateRequest } from "../import/node/executor.mjs";
import { profilesFor } from "../import/engines/profiles.mjs";
import { checkProfiles } from "../import/engines/check.mjs";
import { triage, orderEngines, baselineEvidence, knowledgeDigest } from "../import/core/triage/index.mjs";
import { RULES } from "../import/knowledge/rules.mjs";
import * as GC from "../import/core/triage/goconstraint.mjs";
import { parseGoMod, goEvidence } from "../import/core/triage/go.mjs";
import { evalCfg, RUST_TARGETS, parseCargoLock, directDependencies, packageEngines, ungatedUnixUses } from "../import/core/triage/rust.mjs";
import { zipRead, tarEntries, gunzip } from "../import/core/triage/archive.mjs";

// A stored (uncompressed) zip, enough for archive + Go-module tests.
function makeZip(files) {
  const enc = new TextEncoder(); const parts = []; const central = []; let off = 0;
  const u16 = (v) => [v & 255, (v >> 8) & 255], u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
  for (const [name, content] of Object.entries(files)) {
    const n = enc.encode(name), d = enc.encode(content);
    const local = [...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(d.length), ...u32(d.length), ...u16(n.length), ...u16(0)];
    parts.push(Uint8Array.from(local), n, d);
    central.push(Uint8Array.from([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(d.length), ...u32(d.length), ...u16(n.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off)]), n);
    off += local.length + n.length + d.length;
  }
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const end = Uint8Array.from([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(Object.keys(files).length), ...u16(Object.keys(files).length), ...u32(cdSize), ...u32(off), ...u16(0)]);
  const all = [...parts, ...central, end]; const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0)); let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

export default async function run(ok) {
  // --- static evidence: Go build constraints (ADR-0018) ---
  {
    const wasm = GC.GO_TARGETS.wasm, riscv = GC.GO_TARGETS.riscv;
    ok(GC.fileNameOk("tty_linux.go", riscv) && !GC.fileNameOk("tty_linux.go", wasm) && GC.fileNameOk("tty_wasip1.go", wasm), "go: file-name OS suffix");
    ok(GC.fileNameOk("linux.go", wasm), "go: a bare 'linux.go' carries no constraint (go/build rule)");
    ok(!GC.fileNameOk("x_linux_amd64.go", riscv) && GC.fileNameOk("x_linux_riscv64.go", riscv), "go: OS_ARCH suffix");
    const tagsW = GC.goTags(wasm), tagsR = GC.goTags(riscv);
    ok(!GC.evalGoBuild("unix", tagsW) && GC.evalGoBuild("unix", tagsR), "go: the unix tag excludes wasip1");
    ok(GC.evalGoBuild("!windows && !plan9", tagsW) && !GC.evalGoBuild("linux || darwin", tagsW) && GC.evalGoBuild("go1.21 && (wasip1 || js)", tagsW), "go: //go:build expressions");
    ok(!GC.fileIncluded("a.go", "//go:build ignore\n\npackage main\n", wasm) && !GC.fileIncluded("a.go", "package x\n\nimport \"C\"\n", riscv), "go: ignore-tagged and cgo files are never compiled here");
    ok(!GC.fileIncluded("a.go", "// +build linux darwin\n\npackage x\n", wasm) && GC.fileIncluded("a.go", "// +build linux darwin\n\npackage x\n", riscv), "go: legacy +build lines");
    ok(GC.includedOnSomePlatform("t_windows.go", "package x") && !GC.includedOnSomePlatform("gen.go", "//go:build ignore\n\npackage main"), "go: platform variant vs always-excluded file");
    const src = "package x\n\nimport (\n\tisatty \"github.com/mattn/go-isatty\"\n\t\"os\"\n)\n\nconst (\n\tA = 1\n\tB, C = 2, 3\n)\n\ntype T struct{}\n\nvar v = 1\n\nfunc F() {}\nfunc (t T) M() {}\nfunc init() {}\n";
    ok([...GC.topLevelDecls(src)].sort().join() === "A,B,C,F,T,v", "go: top-level declarations (methods and init excluded)");
    ok(JSON.stringify(GC.importsWithNames(src)) === JSON.stringify([{ name: "isatty", path: "github.com/mattn/go-isatty" }, { name: null, path: "os" }]), "go: imports with local names");
    ok(GC.usesName("package x\nfunc g() { readAll() }\n", "readAll") && !GC.usesName("package x\nfunc g() { out := 1; _ = out }\n", "out"), "go: a local of the same name is not a use of the package-level symbol");
    ok(!GC.usesName("package x\n// readAll is not called\nvar s = \"readAll\"\n", "readAll"), "go: comments and strings are not uses");
    const gm = parseGoMod("module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.1.0 // indirect\n)\nrequire github.com/e/f v2.0.0\nreplace github.com/a/b => github.com/x/b v1.2.4\n");
    ok(gm.module === "example.com/app" && gm.require.size === 3 && gm.replace.get("github.com/a/b").path === "github.com/x/b", "go: go.mod requires and replaces");
  }

  // --- static evidence: a Go module whose dependency has no wasip1 code ---
  {
    const app = makeZip({
      "example.com/app@v1.0.0/go.mod": "module example.com/app\n\ngo 1.22\n\nrequire example.com/tty v0.1.0\n",
      "example.com/app@v1.0.0/main.go": "package main\n\nimport \"example.com/tty\"\n\nfunc main() { _ = tty.IsTerminal(1) }\n",
    });
    const dep = makeZip({
      "example.com/tty@v0.1.0/go.mod": "module example.com/tty\n",
      "example.com/tty@v0.1.0/tty_unix.go": "//go:build unix\n\npackage tty\n\nfunc IsTerminal(fd int) bool { return true }\n",
      "example.com/tty@v0.1.0/tty_windows.go": "package tty\n\nfunc IsTerminal(fd int) bool { return false }\n",
      "example.com/tty@v0.1.0/doc.go": "package tty\n",
    });
    const zips = { "https://proxy.golang.org/example.com/app/@v/v1.0.0.zip": app, "https://proxy.golang.org/example.com/tty/@v/v0.1.0.zip": dep };
    const fetchFn = async (u) => (zips[u] ? new Response(zips[u]) : new Response("", { status: 404 }));
    const ev = await goEvidence({ ecosystem: "go", name: "app", version: "1.0.0", goModule: "example.com/app", goPackage: ".", source: { kind: "gomod", module: "example.com/app", version: "v1.0.0" } }, { fetchFn });
    const w = ev.predicted.find((p) => p.engine === "wasm");
    ok(w && w.module === "example.com/tty" && /undefined: tty\.IsTerminal/.test(w.detail), "go evidence: predicts the wasip1 'undefined:' failure and names the dependency");
    ok(!ev.predicted.some((p) => p.engine === "riscv"), "go evidence: the same dependency compiles for linux/riscv64");
    ok(ev.complete && ev.packages.some((p) => p.name === "example.com/tty" && p.version === "v0.1.0"), "go evidence: complete, and the dependency is listed for knowledge rules");
    const t = triage({ resolved: { ecosystem: "go", name: "app", version: "1.0.0", goModule: "example.com/app", source: { kind: "gomod", module: "example.com/app", version: "v1.0.0" } }, evidence: { ...ev, needs: [], packages: [] }, profiles: profilesFor({ elf: "0.3.0", wasm: "0.3.0", sdk: "0.3.0", nodeElf: "0.1.0" }) });
    ok(t.engines.find((e) => e.engine === "wasm").verdict === "blocked" && t.engines.find((e) => e.engine === "wasm").reasons[0].code === "predicted-build-failure", "go evidence: a predicted failure blocks the engine (a prediction, not 'impossible')");
    const z = await zipRead(dep, (n) => n.endsWith(".go"));
    ok(z.names.length === 4 && z.files.size === 3, "archive: zip central directory + selected entries");
  }

  // --- static evidence: Rust ---
  {
    const R5 = RUST_TARGETS;
    ok(evalCfg("unix", R5.riscv) === true && evalCfg("unix", R5.wasm) === false && evalCfg('target_os = "wasi"', R5.wasm) === true, "rust cfg: unix / target_os");
    ok(evalCfg('all(not(windows), not(target_arch = "riscv64"))', R5.riscv) === false && evalCfg('all(not(windows), not(target_arch = "riscv64"))', R5.wasm) === true, "rust cfg: all/not (fd's jemalloc condition)");
    ok(evalCfg('feature = "x"', R5.wasm) === null && evalCfg('any(unix, feature = "x")', R5.riscv) === true, "rust cfg: unknown predicates are three-valued");
    const lock = parseCargoLock('version = 3\n\n[[package]]\nname = "app"\nversion = "1.0.0"\ndependencies = [\n "jemallocator",\n "regex 1.10.0",\n]\n\n[[package]]\nname = "jemallocator"\nversion = "0.5.4"\ndependencies = [\n "jemalloc-sys",\n]\n\n[[package]]\nname = "jemalloc-sys"\nversion = "0.5.4"\n\n[[package]]\nname = "regex"\nversion = "1.10.0"\n');
    ok(lock.length === 4 && lock[0].deps.join() === "jemallocator,regex", "rust: Cargo.lock packages and dependency names");
    const toml = '[package]\nname = "app"\n\n[features]\ndefault = [\n    "base",\n]\nbase = ["use-jemalloc"]\nuse-jemalloc = ["jemallocator"]\nother = ["dep:extra"]\n\n[dependencies.regex]\nversion = "1"\n\n[dependencies.extra]\nversion = "1"\noptional = true\n\n[target.\'cfg(all(not(windows), not(target_arch = "riscv64")))\'.dependencies.jemallocator]\nversion = "0.5"\noptional = true\n';
    const direct = directDependencies(toml);
    ok([...direct.get("jemallocator")].join() === "wasm" && [...direct.get("regex")].sort().join() === "riscv,wasm", "rust: target-specific dependency evaluated per engine; multi-line default features enable it");
    ok(direct.get("extra").size === 0, "rust: an optional dependency no default feature enables is built for no engine");
    const eng = packageEngines(lock, "app", direct);
    ok([...eng.get("jemalloc-sys@0.5.4")].join() === "wasm", "rust: engines propagate to transitive dependencies");
    const gated = ungatedUnixUses([
      { name: "src/lib.rs", src: "#[cfg(unix)]\nmod unix;\nmod util;\n" },
      { name: "src/unix.rs", src: "use std::os::unix::fs::PermissionsExt;\n" },
      { name: "src/util.rs", src: "#[cfg(unix)]\npub fn f(\n    p: &Path,\n) -> bool {\n    use std::os::unix::ffi::OsStrExt;\n    true\n}\n" },
      { name: "src/main.rs", src: "use std::os::unix::process::CommandExt;\nfn main() {}\n" },
    ]);
    ok(gated.length === 1 && gated[0].file === "src/main.rs", "rust: unix uses gated by a cfg'd module or a cfg'd multi-line item are not counted; an ungated one is");
  }

  // --- static evidence: npm ---
  {
    const S = await import("../import/core/triage/semver.mjs");
    const N = await import("../import/core/triage/npm.mjs");
    ok(S.satisfies("1.2.3", "^1.0.0") && !S.satisfies("2.0.0", "^1.0.0") && S.satisfies("0.2.5", "^0.2.1") && !S.satisfies("0.3.0", "^0.2.1") && S.satisfies("0.0.3", "^0.0.3") && !S.satisfies("0.0.4", "^0.0.3"), "semver: caret ranges incl. 0.x");
    ok(S.satisfies("1.2.9", "~1.2.3") && !S.satisfies("1.3.0", "~1.2.3") && S.satisfies("1.4.0", "1.x") && S.satisfies("2.0.0", ">=1.0.0 <3") && !S.satisfies("3.0.0", ">=1.0.0 <3"), "semver: tilde, x-ranges, comparator sets");
    ok(S.satisfies("1.5.0", "1.0.0 - 2.0.0") && S.satisfies("3.1.0", "^1.0.0 || ^3.0.0") && S.satisfies("9.9.9", "*"), "semver: hyphen ranges, ||, *");
    ok(!S.satisfies("2.0.0-beta.1", "^1.0.0 || >=2.0.0") && S.satisfies("2.0.0-beta.2", ">=2.0.0-beta.1"), "semver: prereleases only when the range names one on the same tuple");
    ok(S.maxSatisfying(["1.0.0", "1.4.2", "1.10.0", "2.0.0"], "^1.0.0") === "1.10.0" && S.maxSatisfying(["1.0.0", "1.4.2"], "^1.0.0", "1.0.0") === "1.0.0", "semver: highest match, dist-tags.latest preferred");
    const uses = N.builtinUses('const fs = require("fs");\nimport { join } from "node:path";\nconst h = await import("http2");\nrequire("left-pad");');
    ok(JSON.stringify(uses) === JSON.stringify([{ name: "fs", how: "require" }, { name: "path", how: "esm" }, { name: "http2", how: "dynamic" }]), "npm: built-in uses with how they are loaded; packages are not built-ins");
    ok(N.apiUses('fs.createReadStream(p).pipe(x)').join() === "fs.createReadStream" && N.apiUses('const { cpSync } = require("node:fs")').join() === "fs.cpSync" && N.apiUses("fs.readFileSync(p)").length === 0, "npm: watched fs functions are found, supported ones are not");
    // A tiny registry: app → a@^1 (hoisted) and b → a@^2 (nested under b).
    const doc = (versions, latest) => ({ "dist-tags": { latest }, versions });
    const v = (deps = {}, extra = {}) => ({ dependencies: deps, dist: { tarball: "https://registry.npmjs.org/x/-/x.tgz", integrity: "sha512-AAAA" }, ...extra });
    const REG = {
      a: doc({ "1.0.0": v(), "1.2.0": v(), "2.1.0": v() }, "2.1.0"),
      b: doc({ "1.0.0": v({ a: "^2.0.0" }) }, "1.0.0"),
      "@esbuild/linux-x64": doc({ "1.0.0": v({}, { os: ["linux"], cpu: ["x64"] }) }, "1.0.0"),
    };
    const fetchFn = async (u) => { const n = decodeURIComponent(u.replace("https://registry.npmjs.org/", "")); return REG[n] ? new Response(JSON.stringify(REG[n])) : new Response("{}", { status: 404 }); };
    const t = await N.resolveNpmTree({ npm: { dependencies: { a: "^1.0.0", b: "^1.0.0" }, optionalDependencies: { "@esbuild/linux-x64": "1.0.0" } } }, { fetchFn });
    ok(t.tree.map((p) => `${p.path}@${p.version}`).join() === "node_modules/a@1.2.0,node_modules/b@1.0.0,node_modules/b/node_modules/a@2.1.0", "npm tree: hoisted where possible, nested on conflict (as npm lays it out)");
    ok(t.platformOptional.length === 1 && t.platformOptional[0].name === "@esbuild/linux-x64", "npm tree: os/cpu-restricted optionals are recognized as platform binaries, not installed");
    const profiles = profilesFor({ elf: "0.3.0", wasm: "0.3.0", sdk: "0.3.0", nodeElf: "0.1.0" });
    const app = { ecosystem: "npm", name: "json5", version: "2.2.3", source: { kind: "npm", name: "json5", version: "2.2.3" } };
    const tri = triage({ resolved: app, evidence: { needs: [], packages: [], builtins: [{ name: "fs", strength: "hard" }], apis: [{ api: "fs.createReadStream", strength: "hard", source: "json5/lib/cli.js" }] }, profiles });
    ok(tri.engines.find((e) => e.engine === "node").verdict === "impossible" && tri.engines.find((e) => e.engine === "riscv-node").verdict === "plausible", "triage: a missing fs function used by the CLI entry rules nodert out; real Node on RISC-V stays viable");
  }

  // --- feasibility triage (ADR-0018) ---
  {
    const problems = checkProfiles();
    ok(problems.length === 0, `engine profiles cover the pinned runtimes${problems.length ? `: ${problems.join("; ")}` : ""}`);
    const profiles = profilesFor({ elf: "0.3.0", wasm: "0.3.0", sdk: "0.3.0", nodeElf: "0.1.0" });
    const goApp = (module, version) => ({ ecosystem: "go", name: module.split("/").pop(), version: version.replace(/^v/, ""), goModule: module, source: { kind: "gomod", module, version } });
    const rustApp = (name, version) => ({ ecosystem: "rust", name, version, source: { kind: "crate", name, version } });
    const v = (r, engine) => r.engines.find((e) => e.engine === engine);

    // Go: the runtime's heap arena needs large reservations the RISC-V runner cannot give.
    const g = triage({ resolved: goApp("github.com/tomnomnom/gron", "v0.7.1"), evidence: baselineEvidence(goApp("github.com/tomnomnom/gron", "v0.7.1")), profiles });
    ok(v(g, "riscv").verdict === "impossible" && v(g, "riscv").reasons[0].capability === "mmap.reserve-large", "triage: Go on RISC-V is impossible (mmap.reserve-large)");
    ok(v(g, "wasm").verdict === "plausible", "triage: Go on wasm is plausible without further evidence");
    // A dependency rule from the knowledge base blocks wasm, naming the dependency.
    const ge = baselineEvidence(goApp("github.com/tomnomnom/gron", "v0.7.1"));
    ge.packages.push({ name: "github.com/fatih/color", version: "v1.7.0", scope: "dependency" });
    const g2 = triage({ resolved: goApp("github.com/tomnomnom/gron", "v0.7.1"), evidence: ge, profiles });
    ok(v(g2, "wasm").verdict === "blocked" && /fatih\/color@v1\.7\.0/.test(v(g2, "wasm").reasons[0].detail), "triage: gron's fatih/color v1.7.0 blocks wasm, naming the dependency");
    ok(orderEngines(g2).viable.length === 0, "triage: gron has no viable engine — zero containers");
    const ge3 = baselineEvidence(goApp("github.com/tomnomnom/gron", "v0.7.1"));
    ge3.packages.push({ name: "github.com/fatih/color", version: "v1.18.0", scope: "dependency" });
    ok(v(triage({ resolved: goApp("github.com/tomnomnom/gron", "v0.7.1"), evidence: ge3, profiles }), "wasm").verdict === "plausible", "triage: an exact-version rule does not fire for another version");
    // App-scoped rules match the app, not a dependency of the same name.
    const sd = triage({ resolved: rustApp("sd", "1.0.0"), evidence: baselineEvidence(rustApp("sd", "1.0.0")), profiles });
    ok(v(sd, "wasm").verdict === "blocked" && v(sd, "riscv").verdict === "blocked", "triage: sd 1.0.0 is blocked on both engines by recorded evidence");
    ok(v(triage({ resolved: rustApp("sd", "1.1.0"), evidence: baselineEvidence(rustApp("sd", "1.1.0")), profiles }), "wasm").verdict === "plausible", "triage: a newer sd is not pre-judged");
    // jemalloc only matters when the app enables it for the RISC-V target.
    const rg = baselineEvidence(rustApp("ripgrep", "14.1.1"));
    rg.packages.push({ name: "jemalloc-sys", version: "0.5.4+5.3.0-patched", scope: "dependency", engines: ["riscv"] });
    const rgT = triage({ resolved: rustApp("ripgrep", "14.1.1"), evidence: rg, profiles });
    ok(v(rgT, "riscv").verdict === "blocked" && v(rgT, "wasm").verdict === "plausible", "triage: ripgrep's musl-only jemalloc blocks RISC-V, not wasm");
    rg.packages[1].engines = ["wasm"];
    ok(v(triage({ resolved: rustApp("ripgrep", "14.1.1"), evidence: rg, profiles }), "riscv").verdict === "plausible", "triage: a jemalloc not enabled for the RISC-V target does not block it");
    // Soft needs make an engine risky, not impossible; risky still builds, after plausible ones.
    const thr = baselineEvidence(rustApp("par", "1.0.0"));
    thr.needs.push({ capability: "threads.parallel", strength: "soft", why: "spawns threads", source: "src/main.rs" });
    const thrT = triage({ resolved: rustApp("par", "1.0.0"), evidence: thr, profiles });
    ok(v(thrT, "wasm").verdict === "risky" && v(thrT, "riscv").verdict === "risky", "triage: a soft need of a missing/limited capability is risky");
    const ord = orderEngines({ ecosystem: "rust", engines: [{ engine: "wasm", verdict: "risky" }, { engine: "riscv", verdict: "plausible" }] }); const ord2 = orderEngines({ ecosystem: "rust", engines: [{ engine: "wasm", verdict: "plausible" }, { engine: "riscv", verdict: "likely" }] });
    ok(ord.viable.map((e) => e.engine).join() === "wasm,riscv" && ord2.viable.map((e) => e.engine).join() === "riscv,wasm", "triage: cheapest engine first, a risk does not reorder, positive evidence does");
    // Learned rules: the exact app version on that engine.
    const learned = [{ engine: "wasm", package: "zet", version: "2.1.0", reason: "build failed before: unsupported-target", evidence: "import abc" }];
    ok(v(triage({ resolved: rustApp("zet", "2.1.0"), evidence: baselineEvidence(rustApp("zet", "2.1.0")), profiles, learned }), "wasm").verdict === "blocked", "triage: a learned failure blocks the identical rebuild");
    ok(v(triage({ resolved: rustApp("zet", "2.2.0"), evidence: baselineEvidence(rustApp("zet", "2.2.0")), profiles, learned }), "wasm").verdict === "plausible", "triage: a learned failure does not cover a new version");
    // Boa has no CLI contract yet: blocked with a policy reason.
    const js = triage({ resolved: { ecosystem: "npm", name: "x", version: "1.0.0", source: { kind: "npm", name: "x", version: "1.0.0" } }, evidence: { needs: [], packages: [], builtins: [] }, profiles });
    ok(v(js, "boa").verdict === "blocked" && v(js, "boa").reasons.some((r) => r.code === "no-cli-contract"), "triage: boa is blocked until a CLI contract exists");
    // The knowledge digest changes when a rule changes (so an import is re-triaged).
    const d1 = await knowledgeDigest(profiles), d2 = await knowledgeDigest(profiles, [...RULES, { id: "x", ecosystem: "go", package: "p", versions: "*", scope: "dependency", engine: "wasm", effect: "blocked", reason: "r" }]);
    ok(/^[0-9a-f]{64}$/.test(d1) && d1 !== d2, "triage: knowledge digest covers the rules");
    ok(RULES.every((r) => r.id && r.reason && r.evidence?.length && ["blocked", "risky"].includes(r.effect)), "knowledge: every rule has an id, a reason, evidence and a known effect");
  }
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  const rejects = async (fn) => { try { await fn(); return false; } catch (e) { return e; } };

  // --- references ---
  ok(normalizeRef("github:SharkDP/FD@v10.2.0") === "github:sharkdp/fd@v10.2.0", "ref: github normalized to lowercase owner/repo");
  ok(parseRef("github:sharkdp/fd.git").repo === "fd", "ref: .git suffix stripped");
  ok(parseRef("cargo:hyperfine@1.19.0").version === "1.19.0", "ref: cargo exact version");
  ok(parseRef("go:mvdan.cc/sh/v3/cmd/shfmt@v3.10.0").path === "mvdan.cc/sh/v3/cmd/shfmt", "ref: go package path");
  for (const bad of ["http://example.com/x", "https://github.com/a/b", "github:a/b/c", "github:../x", "github:a/b@v1 x", "github:a/b@", "cargo:foo@^1.0", "cargo:foo@1", "go:example.org/x", "go:example.org/x@latest", "go:localhost/x@v1.0.0", "file:/etc/passwd", "oci:reg/x@sha256:abc", "github:a/b\n", "", "x".repeat(400)]) {
    ok(throws(() => parseRef(bad)), `ref: rejects ${JSON.stringify(bad.slice(0, 40))}`);
  }

  // --- network policy: only allowlisted https hosts, redirects re-checked ---
  {
    const calls = [];
    const fake = (table) => async (url, init) => { calls.push({ url, auth: init.headers.authorization }); const r = table[url]; return new Response(r.body ?? "", { status: r.status, headers: r.headers || {} }); };
    ok((await rejects(() => safeFetch("https://evil.example/x", { fetchFn: fake({}) }))) instanceof FetchPolicyError, "fetch: non-allowlisted host refused");
    ok((await rejects(() => safeFetch("http://api.github.com/x", { fetchFn: fake({}) }))) instanceof FetchPolicyError, "fetch: plain http refused");
    ok((await rejects(() => safeFetch("https://api.github.com:8443/x", { fetchFn: fake({}) }))) instanceof FetchPolicyError, "fetch: non-default port refused");
    ok((await rejects(() => safeFetch("https://10.0.0.1/x", { fetchFn: fake({}) }))) instanceof FetchPolicyError, "fetch: IP literal refused");
    const e = await rejects(() => safeFetch("https://api.github.com/a", { fetchFn: fake({ "https://api.github.com/a": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } } }) }));
    ok(e instanceof FetchPolicyError, "fetch: redirect to a metadata address refused");
    calls.length = 0;
    const res = await safeFetch("https://api.github.com/a", { githubToken: "tok", fetchFn: fake({ "https://api.github.com/a": { status: 302, headers: { location: "https://codeload.github.com/z" } }, "https://codeload.github.com/z": { status: 200, body: "ok" } }) });
    ok(res.status === 200 && calls[0].auth === "Bearer tok" && calls[1].auth === undefined, "fetch: token sent to api.github.com only, dropped on redirect");
  }

  // --- canonical JSON: identical to lib/manifest canonicalize, RFC 8785 ordering ---
  {
    const v = { b: [3, { z: 1, a: null }], a: "é\n\"", "€": 1e21, "\u0000": 0.1, n: -0, t: true, u: undefined };
    ok(ccanon.canonicalize(v) === canonicalize(v), "canonical: byte-identical to lib/manifest canonicalize");
    ok(ccanon.canonicalize({ b: 1, a: 2, A: 3, x10: 4, x9: 5 }) === '{"A":3,"a":2,"b":1,"x10":4,"x9":5}', "canonical: keys sorted by UTF-16 code unit");
    ok(ccanon.canonicalize({ x: 1e21, y: 1.5, z: 100 }) === '{"x":1e+21,"y":1.5,"z":100}', "canonical: ECMAScript number form");
    ok(throws(() => ccanon.canonicalize({ x: NaN })), "canonical: rejects non-finite numbers");
    ok((await ccanon.sha256Hex("abc")) === sha256hex("abc"), "canonical: WebCrypto sha256 matches node crypto");
  }

  // --- licence policy ---
  {
    const p = getPolicy();
    const st = (e) => classifyLicense(e, p).status;
    ok(st("MIT") === "pass" && st("MIT OR Apache-2.0") === "pass" && st("Apache-2.0/MIT") === "pass", "licence: permissive expressions pass");
    ok(st("GPL-3.0-only OR MIT") === "pass", "licence: OR passes if any alternative is eligible");
    ok(st("GPL-3.0-only AND MIT") === "review" && st("GPL-3.0-only") === "review", "licence: copyleft needs review");
    ok(st("Apache-2.0 WITH LLVM-exception") === "review", "licence: WITH exception needs review");
    ok(st(null) === "review" && st("(MIT") === "review", "licence: unknown/unparsable needs review");
  }

  // --- planner ---
  const gitSrc = { kind: "git", repo: "https://github.com/sharkdp/fd", tag: "v10.2.0", commit: "b19136871310b01500b4f09eadd7387b8476be47" };
  const rustResolved = { ecosystem: "rust", name: "fd", version: "10.2.0", license: "MIT", source: gitSrc, bins: ["fd"], prebuilt: [] };
  const goResolved = { ecosystem: "go", name: "shfmt", version: "3.10.0", license: "BSD-3-Clause", goPackage: "./cmd/shfmt",
    source: { kind: "gomod", module: "mvdan.cc/sh/v3", version: "v3.10.0", url: "https://proxy.golang.org/mvdan.cc/sh/v3/@v/v3.10.0.zip", sha256: "f".repeat(64), h1: "h1:abc=" }, prebuilt: [] };
  {
    const p = getPolicy();
    const profiles = profilesFor({ elf: "0.3.0", wasm: "0.3.0", sdk: "0.3.0", nodeElf: "0.1.0" });
    const a = plan(rustResolved, p, { profiles });
    ok(a.attempts.map((x) => x.target).join() === "wasm32-wasip1,riscv64gc-linux-musl" && a.skipped.length === 0, "plan: rust attempts both targets, cheapest first");
    ok(JSON.stringify(a) === JSON.stringify(plan(rustResolved, p, { profiles })), "plan: deterministic");
    const g = plan(goResolved, p, { profiles });
    ok(g.attempts.length === 1 && g.attempts[0].target === "wasm32-wasip1" && g.skipped[0].reason === "impossible" && /heap arena/.test(g.skipped[0].detail), "plan: Go riscv64 skipped as impossible (no large reservations), with the reason");
    ok(g.skipped[0].unblockedBy.some((u) => u.kind === "nano" && u.capability === "mmap.reserve-large"), "plan: the skip says what nano would need");
    ok(plan(goResolved, p, {}).attempts.length === 2, "plan: without a profile for the runtime nothing is ruled out");
    ok(plan(goResolved, p, { profiles, force: ["riscv"] }).attempts.length === 2, "plan: an operator can force an engine the triage rules out");
    const pre = plan(rustResolved, p, { profiles, prebuiltVerified: [{ name: "fd-riscv64-musl.tar.gz", url: "https://github.com/sharkdp/fd/releases/download/v10.2.0/fd-riscv64-musl.tar.gz", sha256: "a".repeat(64) }] });
    ok(pre.attempts.length === 3 && pre.attempts[1].strategy === "prebuilt" && pre.attempts[1].target === "riscv64gc-linux-musl", "plan: verified prebuilt asset tried before compiling that target");
    ok(throws(() => plan({ ...rustResolved, bins: ["a", "b"], name: "zzz" }, p, {})), "plan: several binaries without --bin is an error");
    ok(throws(() => plan(rustResolved, p, { bin: "nope" })), "plan: unknown --bin rejected");
    ok(throws(() => plan({ ...rustResolved, bins: null }, p, { bin: "fd; rm -rf /" })), "plan: shell metacharacters in a binary name rejected");

    const nt = normalizeTests([{ id: "find", argv: ["fd", "x", "/in"], fixtures: [{ from: "fixtures/a.txt", to: "/in/a.txt" }] }], "fd", p);
    ok(nt.tests[0].smoke && nt.tests[0].argv.join(" ") === "fd --version" && nt.primary === 1, "tests: smoke test prepended, primary is the first functional test");
    ok(normalizeTests([], "fd", p).primary === -1, "tests: no functional test → no primary");
    {
      const ts = [{ id: "version", smoke: true }, { id: "count" }, { id: "lines" }, { id: "regex" }];
      ok(choosePrimary(ts, { version: { stdoutBytes: 99 }, count: { stdoutBytes: 2 }, lines: { stdoutBytes: 40 }, regex: { stdoutBytes: 40 } }) === 2, "primary: the functional test with the most upstream output (ties keep the earlier), never the smoke test");
      ok(choosePrimary(ts, {}) === -1 && choosePrimary([{ id: "v", smoke: true }], { v: { stdoutBytes: 5 } }) === -1, "primary: none without a usable reference");
    }
    for (const bad of [
      [{ id: "a", argv: ["other"] }], [{ id: "a", argv: [] }], [{ id: "A B", argv: ["fd"] }],
      [{ id: "a", argv: ["fd"], fixtures: [{ from: "../x", to: "/in/x" }] }],
      [{ id: "a", argv: ["fd"], fixtures: [{ from: "x", to: "/etc/passwd" }] }],
      [{ id: "a", argv: ["fd"], fixtures: [{ from: "x", to: "/in/../etc/x" }] }],
      [{ id: "a", argv: ["fd"], fixtures: [{ from: "/abs", to: "/in/x" }] }],
      [{ id: "a", argv: ["fd"], cwd: "/tmp" }],
      [{ id: "a", argv: ["fd"] }, { id: "a", argv: ["fd"] }],
    ]) ok(throws(() => normalizeTests(bad, "fd", p)), `tests: rejects ${JSON.stringify(bad).slice(0, 60)}`);
  }

  // --- templates: consumable by the catalog's existing readers ---
  {
    const p = getPolicy();
    const a = plan(rustResolved, p, {});
    const wasm = a.attempts[0], elf = a.attempts[1];
    const tomlW = T.recipeToml({ name: "fd", version: "10.2.0", target: wasm.target, license: "MIT OR Apache-2.0", source: gitSrc, bin: "fd", topics: ["Text"], requested: "github:sharkdp/fd@v10.2.0" });
    const pw = parseToml(tomlW);
    ok(pw.kind === "wasm-app" && pw.abi === "wasm32-wasip1" && pw.entrypoint.argv[0] === "fd" && pw.status.features[0] === "catalog.recipe.fd", "template: wasm recipe.toml parses with lib/toml");
    // The workflows read `kind` with this exact sed expression.
    const sedKind = (t) => (/^[ \t]*kind[ \t]*=[ \t]*"([^"]*)"/m.exec(t) || [])[1];
    ok(sedKind(tomlW) === "wasm-app", "template: kind line matches the workflow sed pattern");
    const tomlE = T.recipeToml({ name: "fd", version: "10.2.0", target: elf.target, license: "MIT", source: gitSrc, bin: "fd" });
    ok(parseToml(tomlE).kind === undefined && sedKind(tomlE) === undefined && parseToml(tomlE).abi === "riscv64gc-linux-musl", "template: elf recipe.toml omits kind (default)");
    ok(quarantineOf(parseToml(tomlE)) === null, "template: generated recipe is not quarantined");

    const shE = T.buildScript({ ...elf, generatedBy: "github:sharkdp/fd@v10.2.0" });
    ok(shE.includes('clone_pinned "$REPO" "$REV" "$SHA" .src') && shE.includes(gitSrc.commit) && shE.includes("cargo zigbuild --release --locked --target riscv64gc-unknown-linux-musl") && shE.includes("ensure_cargo_zigbuild"), "template: rust elf build.sh pins the commit and builds --locked via zigbuild");
    const shW = T.buildScript(wasm);
    ok(shW.includes("cargo build --release --locked --target wasm32-wasip1") && shW.includes("release/'fd.wasm' out/'fd'") && !shW.includes("zigbuild --release"), "template: rust wasm build.sh");
    const g = plan(goResolved, p, {});
    const goW = T.buildScript(g.attempts[0]), goE = T.buildScript(g.attempts[1]);
    ok(/wasip1/.test(goW) && /go build/.test(goW), "template: Go wasm build.sh trips the wasm-toolchains action grep (wasip1 + go build)");
    ok(goW.includes("GOFLAGS=-mod=readonly GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0") && goW.includes("-trimpath") && goW.includes('fetch_sha256 "$URL" .src.zip "$SHA256"'), "template: Go build is -mod=readonly -trimpath from a sha256-pinned zip");
    ok(goE.includes("GOOS=linux GOARCH=riscv64 CGO_ENABLED=0"), "template: Go elf build.sh");
    ok(throws(() => T.buildScript({ ...elf, source: { ...gitSrc, commit: "abc" } })), "template: refuses an unpinned commit");
    ok(throws(() => T.buildScript({ ...elf, source: { ...gitSrc, repo: "https://evil.example/x/y" } })), "template: refuses a non-GitHub repo URL");
    ok(throws(() => T.buildScript({ ...elf, bin: "fd$(id)" })), "template: refuses an unsafe binary name");
    ok(T.sh("a'b") === `'a'\\''b'`, "template: shell quoting");
    const rj = JSON.parse(T.runJson({ test: { argv: ["fd", "x", "/in"], fixtures: [{ from: "fixtures/a", to: "/in/a" }] }, expect: { exitCode: 0, stdoutSha256: "a".repeat(64) }, budgets: p.budgets }));
    ok(rj.cmd[0] === "fd" && rj.load[0].to === "/in/a" && rj.expect.stdoutSha256.length === 64 && rj.expect.maxInstructions === p.budgets.maxInstructions, "template: run.json carries the golden, never TBD");

    // --- lock + keys ---
    const toolchain = { id: "builder-1", digest: "1".repeat(64) };
    const k1 = await L.buildKey(L.buildInputs({ attempt: elf, toolchain, policy: p }));
    const k2 = await L.buildKey(L.buildInputs({ attempt: { ...elf, index: 99 }, toolchain, policy: p }));
    ok(k1 === k2 && /^[0-9a-f]{64}$/.test(k1), "lock: buildKey is stable and ignores bookkeeping fields");
    ok(k1 !== await L.buildKey(L.buildInputs({ attempt: wasm, toolchain, policy: p })), "lock: buildKey differs per target");
    ok(k1 !== await L.buildKey(L.buildInputs({ attempt: elf, toolchain: { id: "builder-1", digest: "2".repeat(64) }, policy: p })), "lock: buildKey differs per toolchain");
    ok(k1 !== await L.buildKey(L.buildInputs({ attempt: { ...elf, source: { ...gitSrc, commit: "c".repeat(40) } }, toolchain, policy: p })), "lock: buildKey differs per source commit");
    const tests = normalizeTests([{ id: "find", argv: ["fd", "x", "/in"], fixtures: [{ from: "fixtures/a.txt", to: "/in/a.txt" }] }], "fd", p).tests;
    const mk = (runtimeDigest, fx) => L.makeLock({ name: "fd", version: "10.2.0", requested: "github:sharkdp/fd@v10.2.0", resolved: rustResolved, attempt: elf, toolchain, policy: p,
      runtime: { version: "0.3.0", digest: runtimeDigest }, tests, fixtureHashes: { "fixtures/a.txt": fx }, artifact: { sha256: "9".repeat(64), size: 10 } });
    const lockA = await mk("3".repeat(64), "4".repeat(64));
    const lockB = await mk("5".repeat(64), "4".repeat(64));
    const lockC = await mk("3".repeat(64), "6".repeat(64));
    ok(lockA.buildKey === lockB.buildKey && lockA.qualification.qualificationKey !== lockB.qualification.qualificationKey, "lock: a new runtime changes the qualificationKey but not the buildKey");
    ok(lockA.qualification.qualificationKey !== lockC.qualification.qualificationKey, "lock: changing a fixture changes the qualificationKey");
    ok(lockA.requested === "github:sharkdp/fd@v10.2.0" && lockA.resolved.source.commit === gitSrc.commit, "lock: requested ref kept apart from resolved inputs");
    ok((await L.checkLock(lockA, shE)).length === 0, "check-lock: generated lock and build.sh agree");
    ok((await L.checkLock(lockA, shE.replace(gitSrc.commit, "d".repeat(40)))).length > 0, "check-lock: a re-pinned build.sh is detected");
    ok((await L.checkLock({ ...lockA, build: { ...lockA.build, target: "wasm32-wasip1" } }, shE)).length > 0, "check-lock: an edited lock no longer matches its buildKey");
    const rt = JSON.parse(L.serializeLock(lockA));
    ok(L.serializeLock(rt) === L.serializeLock(lockA), "lock: serialization is stable");
    const ik = (targets) => L.importKey({ requested: "github:sharkdp/fd@v10.2.0", resolved: rustResolved, targets, policy: p });
    ok((await ik(["a", "b"])) === (await ik(["b", "a"])) && (await ik(["a"])) !== (await ik(["a", "b"])), "lock: importKey is order-independent over targets and sensitive to the target set");
  }

  // --- gate(): pure function, same verdicts as the CLI ---
  {
    const sys = { nano_version: "0.3.0", supported: [56, 57, 63, 64, 93, 94] };
    const sha = "a".repeat(64);
    const good = { loaded: true, exitCode: 0, stdoutSha256: sha, faulted: false, enosys: false, syscalls: { 64: 3, 93: 1 }, instructions: 10, wallMs: 1 };
    const ex = { exitCode: 0, stdoutSha256: sha, maxInstructions: 100, maxWallMs: 100 };
    ok(gate(good, ex, sys).ok === true, "gate: accepts a conforming verdict");
    ok(gate({ ...good, loaded: false }, ex, sys).check === 1, "gate: 1 not loaded");
    ok(gate({ ...good, exitCode: 2 }, ex, sys).check === 2, "gate: 2 exit code");
    ok(gate(good, { ...ex, stdoutSha256: "TBD" }, sys).check === 3, "gate: 3 TBD golden is a rejection");
    ok(gate({ ...good, stdoutSha256: "b".repeat(64) }, ex, sys).check === 3, "gate: 3 golden mismatch");
    ok(gate({ ...good, faulted: true }, ex, sys).check === 4, "gate: 4 fault");
    ok(gate({ ...good, enosys: true }, ex, sys).check === 5 && gate({ ...good, syscalls: { 9999: 1 } }, ex, sys).check === 5, "gate: 5 ENOSYS / unsupported syscall");
    ok(gate({ ...good, instructions: 1000 }, ex, sys).ok === true && gate({ ...good, instructions: 1000 }, ex, sys).warnings.length === 1, "gate: over-budget is a warning");
    ok(gate({ ...good, budgetExceeded: true }, ex, sys).check === 6, "gate: hard budget cap rejects");
  }

  // --- artifact validation (synthetic binaries) ---
  {
    // Minimal ELF64 LE RISC-V header + one program header.
    const elf = ({ machine = 243, type = 2, flags = 0x5, ptype = 1, dyn = null, cls = 2 } = {}) => {
      const b = new Uint8Array(64 + 56 + 64); const dv = new DataView(b.buffer);
      b.set([0x7f, 0x45, 0x4c, 0x46, cls, 1, 1]); dv.setUint16(16, type, true); dv.setUint16(18, machine, true);
      dv.setBigUint64(32, 64n, true); dv.setUint32(48, flags, true); dv.setUint16(54, 56, true); dv.setUint16(56, 1, true);
      dv.setUint32(64, ptype, true);
      if (dyn !== null) { dv.setBigUint64(64 + 8, 120n, true); dv.setBigUint64(64 + 32, 32n, true); dv.setBigUint64(120, BigInt(dyn), true); }
      return b;
    };
    ok(validateElf(elf()).ok === true && validateElf(elf()).details.linkage === "static", "elf: static RV64 accepted");
    ok(validateElf(elf({ type: 3 })).details.linkage === "static-pie", "elf: static-PIE accepted");
    ok(/PT_INTERP/.test(validateElf(elf({ ptype: 3 })).reason), "elf: PT_INTERP rejected");
    ok(/DT_NEEDED/.test(validateElf(elf({ ptype: 2, dyn: 1 })).reason), "elf: DT_NEEDED rejected");
    ok(validateElf(elf({ ptype: 2, dyn: 0x1e })).ok === true, "elf: PT_DYNAMIC without NEEDED (static-PIE relocs) accepted");
    ok(/RISC-V/.test(validateElf(elf({ machine: 62 })).reason), "elf: x86-64 rejected");
    ok(/lp64d/.test(validateElf(elf({ flags: 0x1 })).reason), "elf: soft-float ABI rejected");
    ok(/64-bit/.test(validateElf(elf({ cls: 1 })).reason), "elf: 32-bit rejected");
    ok(validateElf(new Uint8Array([1, 2, 3])).ok === false && validateElf(new Uint8Array(64)).ok === false, "elf: garbage rejected");

    // Minimal wasm modules built by hand: type, import, function, memory, export, code sections.
    const str = (s) => [s.length, ...Buffer.from(s)];
    const sec = (id, body) => [id, body.length, ...body];
    const wasm = ({ imports = [["wasi_snapshot_preview1", "proc_exit"]], start = true, memory = true, version = [1, 0, 0, 0] } = {}) => {
      const imp = imports.flatMap(([m, n]) => [...str(m), ...str(n), 0x00, 0x00]);
      const exps = [];
      if (start) exps.push([...str("_start"), 0x00, imports.length]);
      if (memory) exps.push([...str("memory"), 0x02, 0x00]);
      return new Uint8Array([0, 0x61, 0x73, 0x6d, ...version,
        ...sec(1, [1, 0x60, 0, 0]),
        ...sec(2, [imports.length, ...imp]),
        ...sec(3, [1, 0]),
        ...sec(5, [1, 0, 1]),
        ...sec(7, [exps.length, ...exps.flat()]),
        ...sec(10, [1, 2, 0, 0x0b]),
      ]);
    };
    const abi = { module: "wasi_snapshot_preview1", functions: ["proc_exit", "fd_write", "sock_accept"], stubbed: ["sock_accept"] };
    ok(validateWasm(wasm(), abi).ok === true, "wasm: WASI command module accepted");
    ok(/outside the wasm runner ABI/.test(validateWasm(wasm({ imports: [["env", "emscripten_thing"]] }), abi).reason), "wasm: foreign import rejected");
    ok(/outside the wasm runner ABI/.test(validateWasm(wasm({ imports: [["wasi_snapshot_preview1", "sock_recv"]] }), abi).reason), "wasm: WASI function the runner lacks rejected");
    ok(/_start/.test(validateWasm(wasm({ start: false }), abi).reason), "wasm: reactor/library module (no _start) rejected");
    ok(/memory/.test(validateWasm(wasm({ memory: false }), abi).reason), "wasm: module without exported memory rejected");
    ok(/component/.test(validateWasm(wasm({ version: [0x0d, 0, 1, 0] }), abi).reason), "wasm: component-model binary rejected");
    ok(validateWasm(wasm({ imports: [["wasi_snapshot_preview1", "sock_accept"]] }), abi).warnings.length === 1, "wasm: stubbed import reported");
    ok(validateWasm(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), abi).ok === false, "wasm: non-wasm rejected");
  }

  // --- reference expectations: a crash or empty output is never a golden ---
  {
    const fn = { id: "f", argv: ["x"] }, smoke = { id: "v", argv: ["x", "--version"], smoke: true };
    const okRef = { exitCode: 0, stdoutBytes: 5, stdoutSha256: "a".repeat(64) };
    ok(referenceProblem(fn, okRef) === null, "oracle: normal reference accepted");
    ok(/no stdout/.test(referenceProblem(fn, { ...okRef, stdoutBytes: 0, stdoutSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" })), "oracle: empty-stdout golden refused for a functional test");
    ok(/must succeed/.test(referenceProblem(fn, { ...okRef, exitCode: 2 })), "oracle: failing reference refused for a functional test");
    ok(/crash/.test(referenceProblem(fn, { ...okRef, exitCode: 139 })) && /killed/.test(referenceProblem(fn, { ...okRef, exitCode: null, signal: "SIGSEGV" })), "oracle: crashed reference refused");
    ok(/timed out/.test(referenceProblem(fn, { ...okRef, timedOut: true })) && /no reference/.test(referenceProblem(fn, undefined)), "oracle: timeout / missing reference refused");
    ok(referenceProblem(smoke, { exitCode: 0, stdoutBytes: 0, stdoutSha256: "x" }) === null, "oracle: a smoke test may be silent");
  }

  // --- failure classification + state machine + report ---
  {
    const c = (log) => R.classifyFailure(log).class;
    ok(c("error: the lock file /work/Cargo.lock needs to be updated but --locked was passed to prevent this") === "missing-lockfile", "classify: missing lockfile");
    ok(c("ERROR: sha256 mismatch for https://x: got a, pinned b") === "pin-mismatch", "classify: pin mismatch");
    ok(c("curl: (6) Could not resolve host: static.crates.io") === "network" && R.classifyFailure("curl: (6) Could not resolve host: x").retryable === true, "classify: network is retryable");
    ok(c("package x: build constraints exclude all Go files in /src") === "unsupported-target", "classify: Go build constraints");
    ok(c("error: failed to run custom build command for `openssl-sys v0.9`") === "c-dependency", "classify: C dependency");
    ok(c("error[E0308]: mismatched types") === "compile-error" && R.classifyFailure("error[E0308]: x").retryable === false, "classify: compile error is not retryable");
    ok(c("error: no bin target named `foo`") === "missing-binary", "classify: missing binary");
    ok(R.classifyFailure("", { timedOut: true }).class === "resource-budget", "classify: timeout");
    ok(c("something odd\nlast line") === "unknown", "classify: unknown keeps the last line");
    // Allocator before the generic build-script rule; a mere mention is not a failure.
    ok(c("   Compiling jemalloc-sys v0.5.4\nerror: failed to run custom build command for `jemalloc-sys v0.5.4+5.3.0-patched`") === "allocator", "classify: a failing jemalloc build script is an allocator failure, not a generic C dependency");
    ok(c("   Compiling jemalloc-sys v0.5.4\nerror[E0425]: cannot find value `x`") === "compile-error", "classify: compiling jemalloc-sys is not itself a failure");
    ok(c("main.go: function too big (exceeds 65536 blocks)") === "toolchain-limit", "classify: Go wasm function-size limit");
    // Attribution: the dependency a deterministic failure comes from.
    const goLog = "# github.com/atotto/clipboard\n/home/builder/go/pkg/mod/github.com/atotto/clipboard@v0.1.4/clipboard.go:12:9: undefined: readAll";
    ok(JSON.stringify(R.classifyFailure(goLog).culprit) === JSON.stringify({ ecosystem: "go", package: "github.com/atotto/clipboard", version: "v0.1.4" }), "attribute: Go module named by the failing file in the module cache");
    ok(R.attributeFailure("/root/go/pkg/mod/github.com/!burnt!sushi/toml@v1.3.2/decode.go:1:1: undefined: x").package === "github.com/BurntSushi/toml", "attribute: Go module-cache case encoding is decoded");
    ok(R.attributeFailure("error: failed to run custom build command for `ring v0.17.8`").package === "ring", "attribute: Rust crate whose build script failed");
    ok(R.attributeFailure("error[E0432]: unresolved import `std::os::unix`\n  --> /home/b/.cargo/registry/src/index.crates.io-6f17d22bba15001f/termios-0.3.3/src/lib.rs:5:5").version === "0.3.3", "attribute: Rust compile error located in a registry crate");
    ok(R.attributeFailure("error[E0308]: mismatched types\n  --> src/main.rs:3:5") === null, "attribute: an error in the app's own code names no dependency");
    ok(R.classifyFailure("curl: (6) Could not resolve host: x /pkg/mod/a@v1/b.go:1:1: ").culprit === undefined, "attribute: never for retryable (infrastructure) failures");
    ok(R.canTransition("qualifying", "awaiting-review") && !R.canTransition("building", "published") && !R.canTransition("published", "building"), "states: only legal transitions");
    const pass = { status: "pass" }, gates = { G0: pass, G1: pass, G2: pass, G3: pass, G4: pass, G5: pass, G6: pass, G7: { status: "skip" } };
    ok(R.attemptVerdict(gates) === "qualified", "verdict: all gates pass → qualified");
    ok(R.attemptVerdict({ ...gates, G3: { status: "skip" } }) === "smoke-only", "verdict: no functional test → smoke-only, not qualified");
    ok(R.attemptVerdict({ ...gates, G4: { status: "fail" } }) === "incompatible", "verdict: a failed gate → incompatible");
    ok(R.attemptVerdict({ ...gates, G0: { status: "review" }, G5: { status: "warn" } }) === "qualified", "verdict: licence review and soft size warning do not block qualification");
    ok(R.attemptVerdict({ ...gates, G6: { status: "review" } }) === "incompatible", "verdict: an unpinned toolchain is not qualified");
    const md = R.renderReport({ app: "fd", version: "1", requested: "github:a/b@v1", importKey: "k".repeat(64), policy: "balanced-v1@1", status: "awaiting-review", attempts: [{ target: "wasm32-wasip1", strategy: "rust", status: "qualified", gates, tests: [] }], skipped: [{ target: "x", strategy: "go", reason: "r", detail: "d|e" }] });
    ok(md.includes("# Import report: fd 1") && md.includes("| G3 correctness | pass |") && md.includes("d\\|e"), "report: renders gates and escapes table cells");
  }

  // --- executor request validation ---
  {
    const base = { schema: 1, attemptId: "abc-b0-g1", kind: "build", name: "fd", bin: "fd", fencing: 1, files: { "build.sh": "#!/bin/sh\n" }, limits: { wallSeconds: 1, outputBytes: 1, logBytes: 1 } };
    const refBase = { ...base, kind: "reference", files: { "reference.sh": "x" } };
    ok(!throws(() => validateRequest(base)), "executor: valid build request accepted");
    for (const [what, bad] of [
      ["path in attemptId", { ...base, attemptId: "../x" }], ["bad name", { ...base, name: "Fd/.." }], ["missing script", { ...base, files: {} }],
      ["file name with slash", { ...base, files: { "build.sh": "x", "../../etc/x": "y" } }], ["no limits", { ...base, limits: {} }], ["no fencing", { ...base, fencing: undefined }],
      ["reference without tests", refBase],
      ["fixture outside /in", { ...refBase, tests: [{ id: "t", argv: ["fd"], fixtures: [{ to: "/etc/passwd", sha256: "a".repeat(64) }] }] }],
      ["fixture traversal", { ...refBase, tests: [{ id: "t", argv: ["fd"], fixtures: [{ to: "/in/../etc/x", sha256: "a".repeat(64) }] }] }],
      ["test for another binary", { ...refBase, tests: [{ id: "t", argv: ["sh", "-c", "id"] }] }],
    ]) ok(throws(() => validateRequest(bad)), `executor: rejects ${what}`);
  }

  // --- executor serve mode: one attempt, then exit (container stops billing) ---
  {
    const { spawn } = await import("node:child_process");
    const { createServer } = await import("node:http");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
    let result = null;
    const cb = createServer((rq, rs) => {
      const chunks = [];
      rq.on("data", (c) => chunks.push(c)).on("end", () => {
        if (rq.method === "POST" && rq.url.endsWith("/result")) result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        rs.writeHead(200).end("{}");
      });
    });
    const cbPort = await listen(cb);
    const probe = createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r));
    const work = mkdtempSync(join(tmpdir(), "executor-test-"));
    const exe = join(dirname(fileURLToPath(import.meta.url)), "..", "import", "node", "executor.mjs");
    const child = spawn(process.execPath, [exe, "serve"], { env: { PATH: process.env.PATH, HOME: work, PORT: String(port), FACTORY_WORK: work, EXECUTOR_EXIT_AFTER_ATTEMPT: "1" }, stdio: "ignore" });
    const exited = new Promise((r) => child.on("exit", (code) => r(code)));
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${port}/healthz`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const request = { schema: 1, attemptId: "t-b0-g1", kind: "build", name: "fd", bin: "fd", fencing: 1, files: { "build.sh": "#!/bin/sh\nexit 3\n" }, limits: { wallSeconds: 30, outputBytes: 1024, logBytes: 4096 } };
    const ack = up ? await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, callback: { url: `http://127.0.0.1:${cbPort}/internal/attempts/t-b0-g1`, token: "t" } }) }) : null;
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 20000))]);
    if (code === "timeout") child.kill("SIGKILL");
    cb.close(); rmSync(work, { recursive: true, force: true });
    ok(ack?.status === 202, "executor serve: accepts the attempt");
    ok(result?.attemptId === "t-b0-g1" && result.status === "failed", "executor serve: posts the failed build's result");
    ok(code === 0, "executor serve: with EXECUTOR_EXIT_AFTER_ATTEMPT=1 it exits after delivering the result");
  }
}
