// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Recipe file templates. Two families:
//
//   * LEGACY_* / legacyRecipeToml / legacyRunJson — the scaffolds
//     tools/new-recipe.mjs has always emitted, moved here unchanged so that
//     script and the import factory share one source.
//   * buildScript / referenceScript / recipeToml / runJson — what the import
//     factory generates: every kind (elf-app, wasm-app), every source kind
//     (git tag, crates.io tarball, Go module zip, prebuilt release asset), all
//     inputs pinned by content.
//
// Generated files must stay readable by the catalog's existing consumers:
//   - tools/lib/toml.mjs (one value per line, basic strings only),
//   - the workflows' sed/grep (`kind = "…"` on its own line),
//   - .github/actions/wasm-toolchains (greps build.sh for `wasip1` + `go build`).
//
// Portable: no node: imports.

// ---------------------------------------------------------------------------
// Legacy scaffolds (byte-compatible with the former new-recipe.mjs)
// ---------------------------------------------------------------------------

export const legacyPinLine = (rev, sha) =>
  `SHA="${sha}"  # commit ${rev} must resolve to; re-pin: git ls-remote $REPO "refs/tags/$REV^{}"`;

export const LEGACY_RUST = (repo, rev, bin, pkg, features, pinLine) => {
  const sel = [
    pkg ? `-p ${pkg}` : "",
    `--bin ${bin}`,
    features ? `--no-default-features --features ${features}` : "",
  ].filter(Boolean).join(" ");
  return `#!/usr/bin/env bash
# Build ${bin} into ./out/${bin} as a static RV64GC musl ELF via cargo-zigbuild —
# it drives the build through zig (bundles musl + a C cross-compiler) and handles
# the musl/libgcc_s quirks that a raw "cargo build + zig linker" trips over.
set -euo pipefail
cd "$(dirname "$0")"
. ../../tools/lib/recipe-pin.sh   # clone_pinned / fetch_sha256 / ensure_cargo_zigbuild (supply-chain pins)
REPO="${repo}"
REV="${rev}"
${pinLine}

ensure_cargo_zigbuild

clone_pinned "$REPO" "$REV" "$SHA" .src
cd .src
# Add the musl target to whatever toolchain the repo PINS (rust-toolchain.toml),
# not just the default — otherwise a pinned toolchain has no riscv64 musl std and
# the build dies with E0463 "can't find crate for \`core\`".
rustup target add riscv64gc-unknown-linux-musl
cargo zigbuild --release --locked --target riscv64gc-unknown-linux-musl ${sel}
cd ..
mkdir -p out
cp .src/target/riscv64gc-unknown-linux-musl/release/${bin} out/${bin}
file out/${bin}
`;
};

export const LEGACY_GO = (repo, rev, bin, pkg, pinLine) => `#!/usr/bin/env bash
# Build ${bin} into ./out/${bin} as a static RV64GC ELF. CGO_ENABLED=0 makes a
# fully static binary with no libc dependency.
set -euo pipefail
cd "$(dirname "$0")"
. ../../tools/lib/recipe-pin.sh   # clone_pinned (supply-chain pin)
REPO="${repo}"
REV="${rev}"
${pinLine}

clone_pinned "$REPO" "$REV" "$SHA" .src
cd .src
mkdir -p ../out
GOOS=linux GOARCH=riscv64 CGO_ENABLED=0 go build -ldflags="-s -w" -o ../out/${bin} ${pkg}
cd ..
file out/${bin}
`;

export const LEGACY_C = (src, bin) => `#!/usr/bin/env bash
# Build ${bin} into ./out/${bin} as a static RV64GC musl ELF. zig cc bundles musl
# and cross-compiles to riscv64 with no extra toolchain.
set -euo pipefail
cd "$(dirname "$0")"
export CC="zig cc -target riscv64-linux-musl"
export AR="zig ar"
mkdir -p out

# TODO: fetch + build the source. ${src.git ? `Repo: ${src.git} @ ${src.rev}` : `Local source: ${src.path}`}
# Single-file C app:
#   $CC -static -march=baseline_rv64 -Oz ${src.path || "src/" + bin + ".c"} -o out/${bin}
# Autotools/make project (clone, configure with the cross CC, make, copy):
#   . ../../tools/lib/recipe-pin.sh && clone_pinned "$REPO" "$REV" "$SHA" .src && cd .src
#   ./configure --host=riscv64-linux-musl CC="$CC" AR="$AR" LDFLAGS="-static" && make -j"$(nproc)"
#   cp <built-binary> ../out/${bin}

file out/${bin}
`;

export function legacyRecipeToml({ name, version, src, bin, topics, caveats }) {
  const lines = [
    `name = "${name}"`,
    `version = "${version}"`,
    `abi = "riscv64gc-linux-musl"`,
    ``,
  ];
  if (src.git) {
    lines.push(`[source]`, `git = "${src.git}"`, `rev = "${src.rev}"`, ``);
  } else {
    lines.push(`[source]`, `path = "${src.path}"`, ``);
  }
  lines.push(`[entrypoint]`, `argv = ["${bin}"]`, `env = { }`, ``);
  if (topics.length) lines.push(`[bundle]`, `topics = [${topics.map((t) => `"${t}"`).join(", ")}]`, ``);
  if (caveats.length) {
    lines.push(`[caveats]`, ...caveats.map((c) => `${c} = true`), ``);
  }
  lines.push(
    `[maintainer]`,
    `name = "userland.run"`,
    `contact = "https://github.com/userland-run/catalog"`,
    ``,
    `[status]`,
    `features = ["catalog.recipe.${name}"]`,
    ``,
  );
  return lines.join("\n");
}

export function legacyRunJson(testCmd) {
  return JSON.stringify(
    {
      cmd: testCmd,
      env: { LANG: "C" },
      load: [],
      expect: {
        exitCode: 0,
        stdoutSha256: "TBD",     // fill via: node tools/capture-golden.mjs <name>
        maxInstructions: 2000000000,
        maxWallMs: 30000,
      },
    },
    null,
    2,
  ) + "\n";
}

// ---------------------------------------------------------------------------
// Factory templates
// ---------------------------------------------------------------------------

export const TARGETS = {
  "riscv64gc-linux-musl": { kind: "elf-app", abi: "riscv64gc-linux-musl", rustTriple: "riscv64gc-unknown-linux-musl", go: { GOOS: "linux", GOARCH: "riscv64" } },
  "wasm32-wasip1": { kind: "wasm-app", abi: "wasm32-wasip1", rustTriple: "wasm32-wasip1", go: { GOOS: "wasip1", GOARCH: "wasm" } },
};

// Single-quote for bash. Every interpolated value goes through this, even
// though the planner has already restricted them to safe character sets.
export const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SAFE_PATHISH = /^[A-Za-z0-9._/@+~-]+$/;
function need(cond, what) { if (!cond) throw new Error(`template: unsafe or missing ${what}`); }

function sourceBlock(source) {
  switch (source.kind) {
    case "git":
      need(/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(source.repo), "git repo URL");
      need(SAFE_PATHISH.test(source.tag), "git tag");
      need(/^[0-9a-f]{40}$/.test(source.commit), "git commit");
      return [
        `REPO=${sh(source.repo)}`,
        `REV=${sh(source.tag)}`,
        `SHA=${sh(source.commit)}   # commit the tag must resolve to`,
        ``,
        `clone_pinned "$REPO" "$REV" "$SHA" .src`,
      ];
    case "crate":
      need(/^https:\/\/static\.crates\.io\/crates\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.+-]+\.crate$/.test(source.url), "crate URL");
      need(/^[0-9a-f]{64}$/.test(source.sha256), "crate sha256");
      return [
        `URL=${sh(source.url)}`,
        `SHA256=${sh(source.sha256)}   # crates.io checksum of the published crate`,
        ``,
        `rm -rf .src .src.crate`,
        `fetch_sha256 "$URL" .src.crate "$SHA256"`,
        `mkdir .src`,
        `tar -xzf .src.crate -C .src --strip-components=1`,
        `rm -f .src.crate`,
      ];
    case "gomod":
      need(/^https:\/\/proxy\.golang\.org\/[A-Za-z0-9._~!/-]+\/@v\/v[0-9A-Za-z.+-]+\.zip$/.test(source.url), "module zip URL");
      need(/^[0-9a-f]{64}$/.test(source.sha256), "module zip sha256");
      need(SAFE_PATHISH.test(source.module) && SAFE_PATHISH.test(source.version), "module path/version");
      return [
        `URL=${sh(source.url)}`,
        `SHA256=${sh(source.sha256)}   # sha256 of the module zip served by proxy.golang.org`,
        ...(source.h1 ? [`# checksum database: ${source.module} ${source.version} ${source.h1}`] : []),
        ``,
        `rm -rf .src .src.zip .src.unz`,
        `fetch_sha256 "$URL" .src.zip "$SHA256"`,
        `mkdir .src.unz`,
        `unzip -q .src.zip -d .src.unz`,
        `mv .src.unz/${sh(`${source.module}@${source.version}`)} .src`,
        `chmod -R u+w .src`,
        `rm -rf .src.unz .src.zip`,
      ];
    default:
      throw new Error(`template: unknown source kind ${source.kind}`);
  }
}

const HEADER = (lines) => [
  `#!/usr/bin/env bash`,
  ...lines.map((l) => `# ${l}`.trimEnd()),
  `set -euo pipefail`,
  `cd "$(dirname "$0")"`,
  `. ../../tools/lib/recipe-pin.sh   # clone_pinned / fetch_sha256 / ensure_cargo_zigbuild (supply-chain pins)`,
];

function cargoSelect({ bin, pkg, features, noDefaultFeatures }) {
  need(SAFE_TOKEN.test(bin), "binary name");
  if (pkg) need(SAFE_TOKEN.test(pkg), "cargo package");
  if (features) need(/^[A-Za-z0-9_,/-]+$/.test(features), "cargo features");
  return [
    pkg ? `-p ${sh(pkg)}` : "",
    `--bin ${sh(bin)}`,
    noDefaultFeatures ? `--no-default-features` : "",
    features ? `--features ${sh(features)}` : "",
  ].filter(Boolean).join(" ");
}

/**
 * build.sh for one attempt.
 * @param {object} a  { strategy: "rust"|"go"|"prebuilt", target, source, bin, pkg?, features?, noDefaultFeatures?, goPackage?, prebuilt?, generatedBy? }
 */
export function buildScript(a) {
  const t = TARGETS[a.target];
  if (!t) throw new Error(`template: unknown target ${a.target}`);
  need(SAFE_TOKEN.test(a.bin), "binary name");
  const by = a.generatedBy ? [`Generated by the import factory from ${a.generatedBy}. Inputs are pinned by content;`, `see build.lock.json. Edit with care: tools/import/check-lock.mjs checks the two agree.`] : [];

  if (a.strategy === "prebuilt") {
    const p = a.prebuilt;
    need(p && /^https:\/\/github\.com\/[A-Za-z0-9._/-]+\/releases\/download\/[A-Za-z0-9._+/-]+$/.test(p.url), "prebuilt asset URL");
    need(/^[0-9a-f]{64}$/.test(p.sha256), "prebuilt sha256");
    const isTar = /\.(tar\.(gz|xz|bz2|zst)|tgz|txz)$/i.test(p.name);
    return [
      ...HEADER([`Take ${a.bin} from the upstream release asset ${p.name} (a prebuilt static`, `RV64GC binary) into ./out/${a.bin}. Nothing is compiled.`, ...by]),
      `URL=${sh(p.url)}`,
      `SHA256=${sh(p.sha256)}   # sha256 of the release asset`,
      ``,
      `rm -rf .pre out && mkdir -p .pre out`,
      ...(isTar
        ? [
            `fetch_sha256 "$URL" .pre/asset "$SHA256"`,
            `mkdir .pre/x`,
            `tar -xf .pre/asset -C .pre/x --no-same-owner`,
            `n=$(find .pre/x -type f -name ${sh(a.bin)} | wc -l | tr -d ' ')`,
            `[ "$n" = 1 ] || { echo "ERROR: expected exactly one file named ${a.bin} in the asset, found $n" >&2; exit 1; }`,
            `cp "$(find .pre/x -type f -name ${sh(a.bin)})" out/${sh(a.bin)}`,
          ]
        : [`fetch_sha256 "$URL" out/${sh(a.bin)} "$SHA256"`]),
      `chmod +x out/${sh(a.bin)}`,
      `rm -rf .pre`,
      `file out/${sh(a.bin)}`,
      ``,
    ].join("\n");
  }

  if (a.strategy === "rust") {
    const sel = cargoSelect(a);
    const wasm = t.kind === "wasm-app";
    return [
      ...HEADER(wasm
        ? [`Build ${a.bin} into ./out/${a.bin} as a wasm32-wasip1 command module.`, ...by]
        : [`Build ${a.bin} into ./out/${a.bin} as a static RV64GC musl ELF via cargo-zigbuild.`, ...by]),
      ...sourceBlock(a.source),
      ``,
      ...(wasm ? [] : [`ensure_cargo_zigbuild`, ``]),
      `cd .src`,
      `# Add the target to whatever toolchain the source pins (rust-toolchain.toml).`,
      `rustup target add ${t.rustTriple}`,
      wasm
        ? `cargo build --release --locked --target ${t.rustTriple} ${sel}`
        : `cargo zigbuild --release --locked --target ${t.rustTriple} ${sel}`,
      `cd ..`,
      `mkdir -p out`,
      `cp .src/target/${t.rustTriple}/release/${sh(a.bin + (wasm ? ".wasm" : ""))} out/${sh(a.bin)}`,
      `chmod +x out/${sh(a.bin)}`,
      `file out/${sh(a.bin)}`,
      ``,
    ].join("\n");
  }

  if (a.strategy === "go") {
    const pkg = a.goPackage || ".";
    need(/^\.(\/[A-Za-z0-9._~-]+)*$/.test(pkg), "Go package path");
    const wasm = t.kind === "wasm-app";
    return [
      ...HEADER(wasm
        ? [`Build ${a.bin} into ./out/${a.bin} as a wasm32-wasip1 command module (GOOS=wasip1).`, ...by]
        : [`Build ${a.bin} into ./out/${a.bin} as a static RV64GC ELF. CGO_ENABLED=0 makes a`, `fully static binary with no libc dependency.`, ...by]),
      ...sourceBlock(a.source),
      ``,
      `mkdir -p out`,
      `cd .src`,
      `# -mod=readonly: dependencies come only from go.sum-verified modules; -trimpath`,
      `# keeps build-host paths out of the binary.`,
      `GOFLAGS=-mod=readonly GOOS=${t.go.GOOS} GOARCH=${t.go.GOARCH} CGO_ENABLED=0 \\`,
      `  go build -trimpath -ldflags "-s -w" -o ../out/${sh(a.bin)} ${sh(pkg)}`,
      `cd ..`,
      `chmod +x out/${sh(a.bin)}`,
      `file out/${sh(a.bin)}`,
      ``,
    ].join("\n");
  }
  throw new Error(`template: unknown strategy ${a.strategy}`);
}

/**
 * Reference build: the same pinned source compiled for the build host, into
 * ./ref/<bin>. Its output on the test fixtures is the oracle (ADR-0015). Not
 * part of the recipe; runs only in the factory.
 */
export function referenceScript(a) {
  need(SAFE_TOKEN.test(a.bin), "binary name");
  const head = HEADER([`Reference build of ${a.bin} for the build host (oracle for expected output).`]);
  if (a.ecosystem === "rust") {
    return [
      ...head, ...sourceBlock(a.source), ``,
      `cd .src`,
      `cargo build --release --locked ${cargoSelect(a)}`,
      `cd ..`,
      `mkdir -p ref`,
      `cp .src/target/release/${sh(a.bin)} ref/${sh(a.bin)}`,
      ``,
    ].join("\n");
  }
  if (a.ecosystem === "go") {
    const pkg = a.goPackage || ".";
    need(/^\.(\/[A-Za-z0-9._~-]+)*$/.test(pkg), "Go package path");
    return [
      ...head, ...sourceBlock(a.source), ``,
      `mkdir -p ref`,
      `cd .src`,
      `GOFLAGS=-mod=readonly CGO_ENABLED=0 go build -trimpath -o ../ref/${sh(a.bin)} ${sh(pkg)}`,
      `cd ..`,
      ``,
    ].join("\n");
  }
  throw new Error(`template: no reference build for ecosystem ${a.ecosystem}`);
}

const q = (s) => JSON.stringify(String(s)); // TOML basic string == JSON string for our character set

export function recipeToml({ name, version, target, license, source, repository, bin, topics = [], requested }) {
  const t = TARGETS[target];
  if (!t) throw new Error(`template: unknown target ${target}`);
  need(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name), "recipe name");
  const lines = [`name = ${q(name)}`, `version = ${q(version)}`];
  if (t.kind !== "elf-app") lines.push(`kind = ${q(t.kind)}`);
  lines.push(`abi = ${q(t.abi)}`);
  if (license) lines.push(`license = ${q(license)}`);
  lines.push(``, `[source]`);
  if (source.kind === "git") lines.push(`git = ${q(source.repo)}`, `rev = ${q(source.tag)}`);
  else if (source.kind === "prebuilt") lines.push(`url = ${q(source.url)}`, `sha256 = ${q(source.sha256)}`, `prebuilt = true`);
  else lines.push(`url = ${q(source.url)}`, `sha256 = ${q(source.sha256)}`);
  if (repository && source.kind !== "git") lines.push(`repository = ${q(repository)}`);
  if (requested) lines.push(`requested = ${q(requested)}`);
  lines.push(``, `[entrypoint]`, `argv = [${q(bin)}]`, `env = { }`, ``);
  if (topics.length) lines.push(`[bundle]`, `topics = [${topics.map(q).join(", ")}]`, ``);
  lines.push(
    `[maintainer]`,
    `name = "userland.run"`,
    `contact = "https://github.com/userland-run/catalog"`,
    ``,
    `[status]`,
    `features = [${q(`catalog.recipe.${name}`)}]`,
    ``,
  );
  return lines.join("\n");
}

/** test/run.json for the recipe's primary test, with the golden filled in. */
export function runJson({ test, expect, budgets }) {
  const run = { cmd: test.argv, env: test.env || { LANG: "C" } };
  if (test.cwd) run.cwd = test.cwd;
  run.load = (test.fixtures || []).map((f) => ({ from: f.from, to: f.to }));
  if (test.stdin !== undefined) run.stdin = test.stdin;
  run.expect = {
    exitCode: expect.exitCode,
    stdoutSha256: expect.stdoutSha256,
    maxInstructions: budgets.maxInstructions,
    maxWallMs: budgets.maxWallMs,
  };
  return JSON.stringify(run, null, 2) + "\n";
}
