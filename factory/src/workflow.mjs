// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Durable import workflow: a thin Cloudflare Workflows shell around
// pipeline.mjs. One instance per (import, generation); the instance id is
// `<importId>-g<generation>`, so starting it twice is rejected by the platform.
//
// Step results stay small (keys/ids); payloads are in R2. Deterministic
// outcomes are recorded as data by the pipeline; only transient errors throw
// and are retried by the step's retry policy.

import { WorkflowEntrypoint } from "cloudflare:workers";
import runtimeLock from "../../tools/nano-runtime.lock.json";
import toolchain from "../toolchain.json";
import { runImportPipeline } from "./pipeline.mjs";
import { proposeRecipePr } from "./github.mjs";

const RETRY = { retries: { limit: 4, delay: "20 seconds", backoff: "exponential" }, timeout: "5 minutes" };

export class ImportWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const env = this.env;
    const stepApi = {
      do: (name, fn) => step.do(name, RETRY, fn),
      sleep: (name, d) => step.sleep(name, d),
      waitForEvent: (name, o) => step.waitForEvent(name, o),
    };
    const deps = {
      runtimeLock,
      toolchain: { id: toolchain.id, digest: toolchain.digest },
      fetchFn: fetch,
      // One container per attempt, addressed by the attempt id.
      startAttempt: async (role, request, callback) => {
        const ns = role === "qualifier" ? env.QUALIFIER : env.BUILDER;
        const res = await ns.getByName(request.attemptId).fetch("http://executor/run", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, callback }),
        });
        if (!res.ok && res.status !== 202) throw new Error(`executor refused the attempt: HTTP ${res.status}`);
      },
      proposePr: (pr) => proposeRecipePr(env, pr),
      // No token configured: stage the recipe in R2 instead of failing the import.
      canProposePr: () => !!env.GITHUB_PR_TOKEN,
    };
    return runImportPipeline(env, event.payload, stepApi, deps);
  }
}
