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

export default async function run(ok) {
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
    const a = plan(rustResolved, p, { nanoVersion: "0.3.0" });
    ok(a.attempts.map((x) => x.target).join() === "wasm32-wasip1,riscv64gc-linux-musl" && a.skipped.length === 0, "plan: rust attempts both targets in policy order");
    ok(JSON.stringify(a) === JSON.stringify(plan(rustResolved, p, { nanoVersion: "0.3.0" })), "plan: deterministic");
    const g = plan(goResolved, p, { nanoVersion: "0.3.0" });
    ok(g.attempts.length === 1 && g.attempts[0].target === "wasm32-wasip1" && g.skipped[0].reason === "go-runtime-arena-mmap", "plan: Go riscv64 skipped as a known runtime blocker, with reason");
    ok(plan(goResolved, p, { nanoVersion: "9.9.9" }).attempts.length === 2, "plan: blocker is tied to the runtime version");
    const pre = plan(rustResolved, p, { nanoVersion: "0.3.0", prebuiltVerified: [{ name: "fd-riscv64-musl.tar.gz", url: "https://github.com/sharkdp/fd/releases/download/v10.2.0/fd-riscv64-musl.tar.gz", sha256: "a".repeat(64) }] });
    ok(pre.attempts.length === 3 && pre.attempts[1].strategy === "prebuilt" && pre.attempts[1].target === "riscv64gc-linux-musl", "plan: verified prebuilt asset tried before compiling that target");
    ok(throws(() => plan({ ...rustResolved, bins: ["a", "b"], name: "zzz" }, p, { nanoVersion: "0.3.0" })), "plan: several binaries without --bin is an error");
    ok(throws(() => plan(rustResolved, p, { nanoVersion: "0.3.0", bin: "nope" })), "plan: unknown --bin rejected");
    ok(throws(() => plan({ ...rustResolved, bins: null }, p, { nanoVersion: "0.3.0", bin: "fd; rm -rf /" })), "plan: shell metacharacters in a binary name rejected");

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
    const a = plan(rustResolved, p, { nanoVersion: "0.3.0" });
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
    const g = plan(goResolved, p, { nanoVersion: "9.9.9" });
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
}
