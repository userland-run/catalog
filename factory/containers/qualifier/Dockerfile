# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
# Copyright (C) 2026 And The Next GmbH - https://userland.run
#
# Import-factory qualifier image (ADR-0007). Runs ONE qualify attempt per
# container: fetches a candidate by hash, validates it, and runs it on the
# pinned nano runtime with the catalog harness. It contains no compiler and no
# upstream source, and holds no signing or publishing credentials.
#
# The nano runtime is fetched at image build time and verified against the
# sha256 pins in tools/nano-runtime.lock.json.
#
# Build from the catalog repo root:
#   docker build -f factory/containers/qualifier/Dockerfile -t userland-factory-qualifier .

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

ARG TARGETARCH
ARG NODE_VERSION=20.20.2
ARG NODE_SHA256_amd64=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
ARG NODE_SHA256_arm64=73093db209e4e9e09dd7d15a47aeaab1b74833830df03efa5f942a1122c5fa71

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN case "$TARGETARCH" in amd64) a=x64; s=$NODE_SHA256_amd64 ;; arm64) a=arm64; s=$NODE_SHA256_arm64 ;; *) echo "unsupported arch $TARGETARCH"; exit 1 ;; esac; \
    curl -fsSL --retry 5 "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${a}.tar.xz" -o /tmp/node.tar.xz; \
    echo "$s  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; rm /tmp/node.tar.xz

WORKDIR /opt/catalog
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tools ./tools

# Pinned runtime, verified against the lock while staging.
RUN NANO_RUNTIME_CACHE=/tmp/nano-cache node tools/import/node/runtime.mjs --stage /opt/runtime && rm -rf /tmp/nano-cache

RUN useradd --create-home --uid 1000 --shell /bin/bash qualifier \
    && mkdir -p /work /job && chown qualifier:qualifier /work /job && chmod -R a+rX /opt/catalog /opt/runtime
USER qualifier
ENV FACTORY_ROLE=qualifier FACTORY_RUNTIME_DIR=/opt/runtime FACTORY_WORK=/work
WORKDIR /work
EXPOSE 8080
# --expose-gc: qualification frees each pass's guest memory explicitly (qualify.mjs).
ENTRYPOINT ["node", "--expose-gc", "/opt/catalog/tools/import/node/executor.mjs"]
CMD ["serve"]
