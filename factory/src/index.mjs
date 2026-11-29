// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Worker entry of the import factory. See api.mjs for the routes.
// This Worker holds no signing key and no publishing credential; release
// stays in the catalog's GitHub workflow (ADR-0008).

import { handle } from "./api.mjs";

export { ImportWorkflow } from "./workflow.mjs";
export { BuilderContainer, QualifierContainer } from "./container.mjs";

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
};
