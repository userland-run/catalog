// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Registers the per-ecosystem static evidence extractors with evidence.mjs.
// Imported for its side effect by every caller of gatherEvidence().

import { registerExtractor } from "./evidence.mjs";
import { goEvidence } from "./go.mjs";
import { rustEvidence } from "./rust.mjs";
import { npmEvidence } from "./npm.mjs";

registerExtractor("go", goEvidence);
registerExtractor("rust", rustEvidence);
registerExtractor("npm", npmEvidence);
