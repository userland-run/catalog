# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
#
# Import-factory builder image (ADR-0005). Runs ONE untrusted build or reference
# attempt per container, as an unprivileged user, and holds no credentials:
# nothing in here can sign, publish, or write a qualification verdict.
#
# Every toolchain is pinned by version and sha256. The versions match the
# catalog CI (zig 0.13.0, cargo-zigbuild 0.23.0, Go 1.27.1, Node 20). cmake, clang
# and libclang are here because recipes' build scripts expect them, as on the
# GitHub Ubuntu runners (zlib-ng via cmake, bindgen via libclang).
#
# Build from the catalog repo root:
#   docker build -f factory/containers/builder/Dockerfile -t userland-factory-builder .
# (linux/amd64 for Cloudflare Containers; the host architecture for local runs.)

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

ARG TARGETARCH
ARG RUST_VERSION=1.100.1
ARG RUSTUP_VERSION=1.29.3
ARG RUSTUP_SHA256_amd64=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
ARG RUSTUP_SHA256_arm64=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282
ARG ZIG_VERSION=0.13.0
ARG ZIG_SHA256_amd64=d45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea
ARG ZIG_SHA256_arm64=041ac42323837eb5624068acd8b00cd5777dac4cf91179e8dad7a7e90dd0c556
ARG GO_VERSION=1.27.1
ARG GO_SHA256_amd64=63d339f0da5ab53635a56f2490a7984dfe12dfcff22ad749f63edaf590168445
ARG GO_SHA256_arm64=3450b45a3f9ee8568792736a5c5e70a1f2e9b36c35a8f74958c03e51d7d92bec
ARG NODE_VERSION=20.20.2
ARG NODE_SHA256_amd64=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
ARG NODE_SHA256_arm64=73093db209e4e9e09dd7d15a47aeaab1b74833830df03efa5f942a1122c5fa71
ARG CARGO_ZIGBUILD_VERSION=0.23.0

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git xz-utils unzip file binutils gcc libc6-dev make \
      cmake clang libclang-dev pkg-config perl \
    && rm -rf /var/lib/apt/lists/*

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# fetch <url> <out> <sha256>
RUN printf '%s\n' '#!/bin/bash' 'set -euo pipefail' \
      'curl -fsSL --retry 5 --retry-all-errors "$1" -o "$2"' \
      'echo "$3  $2" | sha256sum -c -' > /usr/local/bin/fetch && chmod +x /usr/local/bin/fetch

# Node (runs the executor)
RUN case "$TARGETARCH" in amd64) a=x64; s=$NODE_SHA256_amd64 ;; arm64) a=arm64; s=$NODE_SHA256_arm64 ;; *) echo "unsupported arch $TARGETARCH"; exit 1 ;; esac; \
    fetch "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${a}.tar.xz" /tmp/node.tar.xz "$s"; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; rm /tmp/node.tar.xz

# Go
RUN case "$TARGETARCH" in amd64) s=$GO_SHA256_amd64 ;; arm64) s=$GO_SHA256_arm64 ;; esac; \
    fetch "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" /tmp/go.tgz "$s"; \
    tar -xzf /tmp/go.tgz -C /usr/local --no-same-owner; rm /tmp/go.tgz

# Zig (C cross-compiler + musl for cargo-zigbuild)
RUN case "$TARGETARCH" in amd64) a=x86_64; s=$ZIG_SHA256_amd64 ;; arm64) a=aarch64; s=$ZIG_SHA256_arm64 ;; esac; \
    fetch "https://ziglang.org/download/${ZIG_VERSION}/zig-linux-${a}-${ZIG_VERSION}.tar.xz" /tmp/zig.tar.xz "$s"; \
    mkdir -p /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 --no-same-owner; rm /tmp/zig.tar.xz; \
    ln -s /opt/zig/zig /usr/local/bin/zig

RUN case "$TARGETARCH" in amd64) a=x86_64; s=$RUSTUP_SHA256_amd64 ;; arm64) a=aarch64; s=$RUSTUP_SHA256_arm64 ;; esac; \
    fetch "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${a}-unknown-linux-gnu/rustup-init" /usr/local/bin/rustup-init "$s"; \
    chmod +x /usr/local/bin/rustup-init

# Unprivileged build user. /in is the only location test fixtures may be staged
# to (policy fixtureRoot); /work holds the per-attempt workspace.
RUN useradd --create-home --uid 1000 --shell /bin/bash builder \
    && mkdir -p /in /work /job && chown builder:builder /in /work /job
USER builder
ENV HOME=/home/builder
ENV CARGO_HOME=/home/builder/.cargo RUSTUP_HOME=/home/builder/.rustup GOPATH=/home/builder/go
ENV PATH=/home/builder/.cargo/bin:/usr/local/go/bin:/home/builder/go/bin:/usr/local/bin:/usr/bin:/bin

RUN rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" \
      --target riscv64gc-unknown-linux-musl --target wasm32-wasip1 \
    && cargo install --locked --version "${CARGO_ZIGBUILD_VERSION}" cargo-zigbuild \
    && rm -rf "$CARGO_HOME/registry" "$CARGO_HOME/git"

# Toolchain manifest: recorded in every build result and hashed into the buildKey.
USER root
RUN node -e 'const v={id:"builder-2",arch:process.argv[1],rust:process.argv[2],rustup:process.argv[3],zig:process.argv[4],go:process.argv[5],node:process.argv[6],cargoZigbuild:process.argv[7],base:"debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e"};require("fs").writeFileSync("/opt/toolchain.json",JSON.stringify(v,null,2)+"\n")' \
      "$TARGETARCH" "$RUST_VERSION" "$RUSTUP_VERSION" "$ZIG_VERSION" "$GO_VERSION" "$NODE_VERSION" "$CARGO_ZIGBUILD_VERSION"

# The catalog tools the executor needs (pin helpers, validators, executor).
COPY tools /opt/catalog/tools
COPY package.json /opt/catalog/package.json
RUN chmod -R a+rX /opt/catalog /opt/toolchain.json

USER builder
WORKDIR /work
EXPOSE 8080
ENTRYPOINT ["node", "/opt/catalog/tools/import/node/executor.mjs"]
CMD ["serve"]
