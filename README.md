# nano app catalog

The build, conformance, and distribution pipeline for nano-compatible RISC-V
applications. A submission is a pull request that adds one **recipe**; CI compiles
it to a static RV64GC musl binary, runs it on the **real nano runtime headless**,
and — on merge — packages it into a signed, content-addressed artifact published
to a CDN. No always-on backend.

> 📚 **Documentation: <https://userland.run/docs/sdk-catalog>** (installing apps) and
> [provisioning & recipes](https://userland.run/docs/sdk-provision). See also
> [Part of userland.run](#part-of-userlandrun).

> Specification: [`specs/nano/publish-pipeline.md`](https://github.com/userland-run/specs/blob/main/nano/publish-pipeline.md)

There are currently **~48 published recipes** — BusyBox, Node.js, the TypeScript/ESLint/Prettier
toolchain, and CLI tools like ripgrep, fd, bat, delta, jq/yq, just, tokei, and more. Some apps
(notably `node`) carry an **AppRecipe** block in their signed manifest — a warmup/V8-snapshot
launcher plus run-payload templates — so the SDK's generic `provision()` can install and run them
with no app-specific code. Curated **collections** (`collections.toml`, e.g. `node-dev`, `git`)
bundle related apps for one-call install.

## Runner tiers

Every app targets one **execution tier** (runner), declared by the manifest's
`kind` and carried into the signed index as `appMeta` (`{tier, kind, abi}`), so a
client can group and badge apps by runner without fetching each manifest:

| `kind`         | tier    | ABI                    | runs on                              |
| -------------- | ------- | ---------------------- | ------------------------------------ |
| `elf-app`      | `riscv` | `riscv64gc-linux-musl` | the RISC-V VM (emulated CPU) — default |
| `node-app`     | `node`  | `nodejs`               | the host Node engine (trusted)       |
| `wasm-app`     | `wasm`  | `wasm32-wasip1`        | the wasm runner (host wasm engine)   |
| `boa-app`      | `boa`   | `javascript`           | the Boa sandbox (interpreted JS)     |

`kind` is inferred for a single-binary recipe (wasm magic → `wasm-app`, else
`elf-app`) or declared explicitly in `recipe.toml`; it is absent from a manifest
only when it's the default `elf-app`. Each tier conforms on its **own** runner
(see below), not the emulator.

## Layout

```
recipes/<name>/
  recipe.toml          identity, source, entrypoint, maintainer, kind
  build.sh             produces ./out/<binary> for the recipe's kind:
                       a static RV64GC ELF, a wasm32-wasip1 module, or a JS file
  src/                 in-repo source for node/boa apps (staged by build.sh)
  test/
    run.json           conformance invocation + expected result
    fixtures/          input files staged into the guest VFS
tools/
  validate-elf.sh      pre-flight static / arch checks (elf-app)
  nano-conformance.mjs headless nano runner → JSON verdict (elf-app, RISC-V VM)
  capture-golden.mjs   capture a recipe's golden; dispatches non-elf kinds ↓
  capture-verdict.mjs  run wasm/node/boa apps on their own runner → JSON verdict
  gate.mjs             pass/fail on the 5 conformance checks
  package.mjs          strip, gzip, chunk, hash, sign, manifest
  publish.mjs          npm (→ jsDelivr) submission + index/generation bump
  mirror-r2.mjs        optional Cloudflare R2 mirror
  check-pubkey.mjs     keys/catalog.pub == SDK's pinned key (sdk/src/catalog/pubkey.ts)
  quarantine.mjs       matrix filter: drops quarantined recipes (lib/quarantine.mjs)
  lib/recipe-pin.sh    build.sh helpers: commit-pinned clones, sha256-checked
                       downloads, pinned cargo-zigbuild
  nano-syscalls.json   allowed syscall set, pinned per nano release
  vendor/              pinned nano host modules (memfs, host protocol)
keys/
  catalog.pub          Ed25519 public key (private key is a CI secret)
.github/workflows/
  publish.yml          the pipeline (test on PR; publish on merge to main)
```

## Submitting an app

1. Open a PR adding `recipes/<name>/` with `recipe.toml`, `build.sh`, and
   `test/run.json` (plus any `test/fixtures/`). `build.sh` must pin its inputs
   by content: `clone_pinned "$REPO" "$REV" "$SHA"` (tag + expected commit),
   `fetch_sha256` for downloads, and `cargo zigbuild --locked` when upstream
   ships a `Cargo.lock` (see `tools/lib/recipe-pin.sh`; `new-recipe.mjs`
   scaffolds this).
2. CI compiles, validates, and runs conformance on the literal nano runtime.
   The PR shows pass/fail with the precise reason.
3. A maintainer merges. The publish job packages, signs, and pushes to the CDN,
   then bumps the catalog generation.

No binary reaches the catalog without passing on the runtime users actually run.

### Build toolchains (CI)

Every build job has stable Rust with the `riscv64gc-unknown-linux-musl` and
`wasm32-wasip1` targets, zig 0.13.0 (C cross-compiler, sha256-pinned) and node 20.
Two heavier toolchains are installed only for recipes whose `build.sh` needs them
(`.github/actions/wasm-toolchains`):

- **wasi-sdk 34** (sha256-pinned) → `$WASI_SDK_PATH` — when `build.sh` references
  `WASI_SDK_PATH` (C/C++ → `wasm32-wasip1`).
- **Go 1.27.1** (`actions/setup-go`, exact version) — when `build.sh` runs
  `go build|install|run` and mentions `wasip1` (`GOOS=wasip1 GOARCH=wasm`). Plain
  riscv64 Go recipes use the runner's preinstalled Go.

### Quarantine (known-broken recipes)

A recipe that cannot currently build or conform in CI can be quarantined in its
`recipe.toml` instead of blocking the whole generation:

```toml
[status]
publish = false
reason  = "what is broken + what unblocks it"
```

A quarantined recipe is skipped by all matrices (publish, conformance, capture —
each logs a `::warning::` with the reason) and `package.mjs` refuses to sign it.
Versions it published earlier stay in the index: `publish.mjs` carries the prior
generation's apps forward (signature-verified), at the cas version that holds them. `reason` is
mandatory and `publish` must be a boolean — an invalid quarantine fails the job.
Everything else stays fail-closed: one failing non-quarantined recipe still
blocks the publish. Currently quarantined: `opencode` (needs an off-VM Bun bundle).

## Local development

```bash
# Validate an ELF is static RV64GC baseline:
tools/validate-elf.sh recipes/<name>/out/<binary>

# Capture a recipe's golden — routes by kind automatically:
#   elf-app  → nano-conformance on the RISC-V VM (needs nano.min.wasm)
#   non-elf  → capture-verdict on the app's own runner (needs nano.wasm + boa.wasm)
NANOVM_WASM=../nano/wasm/nano.min.wasm NANO_WASM_DIR=../nano/wasm \
  node tools/capture-golden.mjs <name>

# Or run the elf-app conformance directly:
NANO_VERSION=0.1.0 node tools/nano-conformance.mjs recipes/<name>/out/<binary> \
  --recipe recipes/<name> --report verdict.json
node tools/gate.mjs verdict.json tools/nano-syscalls.json

# Package + dry-run publish (no secrets needed):
node tools/package.mjs artifacts --out dist
node tools/publish.mjs dist            # --dry-run unless NODE_AUTH_TOKEN is set
```

## Consuming the catalog

Apps are installed at runtime through the [SDK](https://github.com/userland-run/sdk): the
`Catalog` client resolves the signed index from the CDN (jsDelivr by default — overridable for
mirrors or tests), verifies the Ed25519 signature and content hashes, and writes the binary into
the guest VFS. `nano.installApp("typescript")` then `nano.run("tsc --version")`, or
`provision(new Catalog(), "node@25.4.0", …)` for the recipe-driven path.

The pipeline publishes two npm packages per catalog generation (served via jsDelivr, versioned `1.0.<generation>`):

- **[`@userland-run/nano-catalog`](https://www.npmjs.com/package/@userland-run/nano-catalog)** — the signed `index.json`: `name@version → manifest sha`, and `locations`: `name@version →` the `nano-cas` version that holds the app.
- **[`@userland-run/nano-cas`](https://www.npmjs.com/package/@userland-run/nano-cas)** — the content-addressed `cas/<sha256>` blobs (gzipped chunks + signed manifests) **new in that generation**: the apps built in that run and the regenerated topic bundles. An app's chunks always sit next to its manifest, so a client fetches each app from one version, and a generation's package is as large as what changed.

Up to generation 12 the line was `0.0.<generation>` and each `nano-cas` version carried every earlier blob forward (131.6 MB at 0.0.12). `nano-cas@0.0.12` stays the home of the apps it holds (their `locations` entry), and SDKs up to 0.3.1, which read only `0.0.x`, keep resolving generation 12.

Publishing uses npm trusted publishing (GitHub OIDC): both packages need a trusted publisher on npmjs.com for `userland-run/catalog`, workflow `publish.yml`.

## Part of userland.run

This is one repo in the **[userland.run](https://userland.run)** workspace:

| Repo | What it is |
| ---- | ---------- |
| [nano](https://github.com/userland-run/nano) | The RV64GC → WASM emulator core (the runtime apps are conformance-tested against) |
| [sdk](https://github.com/userland-run/sdk) | `@userland-run/nano-sdk` — installs + runs catalog apps (`Catalog`, `installApp`, `provision`) |
| [terminal](https://github.com/userland-run/terminal) | `<nano-terminal>` web component with a built-in catalog browser |
| **[catalog](https://github.com/userland-run/catalog)** | Signed app marketplace + publish pipeline — **this repo** |
| [website](https://github.com/userland-run/website) | Landing page + the hosted docs at [userland.run/docs](https://userland.run/docs/) |

Licensed AGPL-3.0-only OR LicenseRef-UEL — see [LICENSE.md](./LICENSE.md).
