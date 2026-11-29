#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Record the builder image's toolchain identity in factory/toolchain.json. The
// control plane compares it with what each build reports, and it is hashed
// into every buildKey — so run this whenever the builder image changes, and
// commit the result with the Dockerfile change.
//
// Usage: node scripts/toolchain.mjs [image]   (default userland-factory-builder:dev)

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { imageToolchain, DEFAULT_IMAGE } from "../../tools/import/node/docker.mjs";

const t = await imageToolchain(process.argv[2] || DEFAULT_IMAGE);
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "toolchain.json");
writeFileSync(out, JSON.stringify({ id: t.id, digest: t.digest, versions: t.versions }, null, 2) + "\n");
console.log(`toolchain ${t.id} ${t.digest} → ${out}`);
