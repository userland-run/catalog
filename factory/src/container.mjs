// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Durable Objects that own one executor container each (ADR-0005). The object
// is addressed by attempt id, so every attempt gets a fresh, disposable
// container; it is destroyed once the attempt is handed over and goes idle.
//
// Uses the Durable Object container API (`this.ctx.container`); the older
// `@cloudflare/containers` helper class is deprecated.
//
// NOT YET VALIDATED AGAINST A REAL ACCOUNT (ADR-0013, Phase 0): instance size,
// cold-start time, and the outbound-network controls. `enableInternet: true`
// is required today because builds fetch from registries and the executor
// calls back to this Worker; restricting egress to the registry allowlist
// (interceptOutboundHttps) is an open item recorded in ADR-0005.

import { DurableObject } from "cloudflare:workers";

const PORT = 8080;

class ExecutorContainer extends DurableObject {
  static instance = "standard-4";
  static idleMs = 5 * 60 * 1000;

  async fetch(request) {
    const c = this.ctx.container;
    if (!c) return new Response("no container bound", { status: 500 });
    if (!c.running) {
      // No secrets are passed: the attempt token arrives in the request body
      // and is valid for this attempt only.
      c.start({ instance: this.constructor.instance, enableInternet: true, env: {} });
    }
    await c.setInactivityTimeout(this.constructor.idleMs);
    const port = c.getTcpPort(PORT);
    // start() returns before the executor listens: wait for /healthz.
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      try { ready = (await port.fetch("http://executor/healthz")).ok; } catch { /* not listening yet */ }
      if (!ready) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!ready) return new Response("executor did not become ready", { status: 503 });
    const url = new URL(request.url);
    return port.fetch(`http://executor${url.pathname}`, request);
  }
}

/** Runs untrusted builds and reference runs. */
export class BuilderContainer extends ExecutorContainer {}

/** Runs qualification only: no compiler, no upstream source. */
export class QualifierContainer extends ExecutorContainer {
  static instance = "standard-2";
}
