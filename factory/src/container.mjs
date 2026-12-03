// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Durable Objects that own one executor container each (ADR-0005). The object
// is addressed by attempt id, so every attempt gets a fresh, disposable
// container.
//
// Uses the Durable Object container API (`this.ctx.container`) with the
// `durable_object` scheduling policy: the image and the instance size are
// chosen here at start(), not in wrangler.jsonc. (The `default` policy and the
// `@cloudflare/containers` helper class are deprecated.)
//
// Cost (Containers bill memory and disk for every second an instance runs,
// CPU only while it is used):
//   - the executor exits as soon as its attempt's result is handed over
//     (EXECUTOR_EXIT_AFTER_ATTEMPT), which stops the instance;
//   - the inactivity timeout is only a backstop for a hung executor, set to the
//     attempt's lease (wall limit + slack), never longer;
//   - sizes are the smallest that build and qualify the acceptance set. The
//     builder gets a whole vCPU: CPU is billed by use, so a faster build costs
//     about the same CPU and less memory/disk time than a slower one.
//
// Not yet validated against a real account (ADR-0013, Phase 0): cold-start
// time and the outbound-network controls. `enableInternet: true` is required
// today because builds fetch from registries and the executor calls back to
// this Worker; restricting egress to the registry allowlist
// (interceptOutboundHttps) is an open item recorded in ADR-0005.

import { DurableObject } from "cloudflare:workers";
import { recordContainerExit } from "./db.mjs";

const PORT = 8080;
const SLACK_MS = 10 * 60 * 1000;          // same slack as the attempt lease (pipeline.mjs)
const DEFAULT_WALL_MS = 15 * 60 * 1000;   // policy balanced-v1 wall limit
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000; // platform maximum

class ExecutorContainer extends DurableObject {
  static image = "builder";
  static instance = { vcpu: 1, memoryMib: 4096, diskMb: 8000 };

  async fetch(request) {
    const c = this.ctx.container;
    if (!c) return new Response("no container bound", { status: 500 });
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.text() : undefined;
    let run = null;
    if (url.pathname === "/run" && body) {
      try { run = JSON.parse(body)?.request || null; } catch { /* the executor rejects it */ }
    }
    if (!c.running) {
      // No secrets are passed: the attempt token arrives in the request body
      // and is valid for this attempt only.
      c.start({
        image: c.images[this.constructor.image],
        instance: this.constructor.instance,
        enableInternet: true,
        env: { EXECUTOR_EXIT_AFTER_ATTEMPT: "1" },
      });
      // Watch the process: if it dies (e.g. out of memory) while its attempt is
      // still open, record the exit code now. A clean exit after the result
      // was delivered changes nothing (recordContainerExit is conditional).
      if (run && typeof run.attemptId === "string" && Number.isInteger(run.fencing)) {
        const { attemptId, fencing } = run;
        const exited = c.monitor().then(() => 0, (e) => (Number.isInteger(e?.exitCode) ? e.exitCode : undefined));
        this.ctx.waitUntil(exited.then((code) => {
          if (code === undefined) return; // monitor gave up (not an exit): leave it to heartbeat/lease
          console.log(JSON.stringify({ event: "container-exit", attemptId, exitCode: code }));
          return recordContainerExit(this.env.DB, attemptId, fencing, code);
        }).catch((e) => console.error(JSON.stringify({ event: "container-exit-record-failed", attemptId, error: String(e?.message || e) }))));
      }
    }
    const w = Number(run?.limits?.wallSeconds);
    const wallMs = w > 0 ? w * 1000 : DEFAULT_WALL_MS;
    await c.setInactivityTimeout(Math.min(wallMs + SLACK_MS, MAX_TIMEOUT_MS));
    const port = c.getTcpPort(PORT);
    // start() returns before the executor listens: wait for /healthz.
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      try { ready = (await port.fetch("http://executor/healthz")).ok; } catch { /* not listening yet */ }
      if (!ready) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!ready) {
      try { await c.destroy(); } catch { /* already stopped */ }
      return new Response("executor did not become ready", { status: 503 });
    }
    return port.fetch(`http://executor${url.pathname}`, { method: request.method, headers: request.headers, body });
  }
}

/** Runs untrusted builds and reference runs: 1 vCPU, 4 GiB, 8 GB disk. */
export class BuilderContainer extends ExecutorContainer {}

/**
 * Runs qualification only (no compiler, no upstream source): ½ vCPU, 4 GiB, 8 GB disk.
 * Measured peak for jsonxf (2026-11-30): wasm 593 MiB, RISC-V 2150 MiB (each
 * nano pass maps 1 GiB of guest RAM). `basic` (1 GiB) was OOM-killed.
 */
export class QualifierContainer extends ExecutorContainer {
  static image = "qualifier";
  static instance = "standard-1";
}
