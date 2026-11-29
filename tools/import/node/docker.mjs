// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Local attempt runner: one disposable builder container per attempt, the same
// image and executor that run under Cloudflare Containers. The container gets
//   - a read-only request file,
//   - one writable bind mount: the object store,
//   - no host environment, no Docker socket, no extra capabilities.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const DEFAULT_IMAGE = process.env.FACTORY_BUILDER_IMAGE || "userland-factory-builder:dev";

export async function dockerAvailable() {
  try { await exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 15000 }); return true; } catch { return false; }
}

/** Toolchain identity of an image: its manifest plus the image id, hashed like the executor does. */
export async function imageToolchain(image = DEFAULT_IMAGE) {
  let manifest, id;
  try {
    manifest = (await exec("docker", ["run", "--rm", "--network", "none", "--entrypoint", "cat", image, "/opt/toolchain.json"], { timeout: 60000 })).stdout;
    id = (await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 15000 })).stdout.trim();
  } catch (e) {
    throw Object.assign(new Error(`builder image ${image} is not available — build it with:\n  docker build -f factory/containers/builder/Dockerfile -t ${image} .\n(${String(e.stderr || e.message).trim().split("\n").pop()})`), { code: "no-builder-image" });
  }
  const versions = JSON.parse(manifest);
  const canon = JSON.stringify(Object.fromEntries(Object.keys(versions).sort().map((k) => [k, versions[k]])));
  return { id: versions.id, digest: createHash("sha256").update(canon).digest("hex"), versions, image: { ref: image, id } };
}

/**
 * Run one executor request in a fresh container.
 * @param {object} request   BuildRequest (see executor.mjs)
 * @param {FsStore} store    filesystem store, bind-mounted read-write
 * @param {object} o         { image, jobDir, onLog }
 * @returns BuildResult (read back from the store — the container's stdout is not trusted for the outcome)
 */
export async function runInContainer(request, store, { image = DEFAULT_IMAGE, jobDir, memory = "6g", onLog = () => {} } = {}) {
  mkdirSync(jobDir, { recursive: true });
  const reqPath = join(jobDir, `${request.attemptId}.request.json`);
  writeFileSync(reqPath, JSON.stringify(request, null, 2));
  const name = `factory-${request.attemptId}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 63);
  const args = [
    "run", "--rm", "--init", "--name", name,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "4096", "--memory", memory,
    "-v", `${store.root}:/job/store`,
    "-v", `${reqPath}:/job/request.json:ro`,
    image, "run", "/job/request.json", "/job/store",
  ];
  // Host-side watchdog: the executor enforces the wall limit itself; this only
  // catches a container that stops responding altogether.
  const hardMs = (request.limits.wallSeconds + 180) * 1000 + (request.kind === "reference" ? (request.tests?.length || 0) * 60_000 : 0);
  const code = await new Promise((done) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST || "" } });
    const timer = setTimeout(() => { execFile("docker", ["kill", name], () => {}); }, hardMs);
    child.stdout.on("data", (c) => onLog(c.toString()));
    child.stderr.on("data", (c) => onLog(c.toString()));
    child.on("close", (c) => { clearTimeout(timer); done(c); });
    child.on("error", () => { clearTimeout(timer); done(-1); });
  });
  rmSync(reqPath, { force: true });
  const key = `attempts/${request.attemptId}/result.json`;
  if (!(await store.has(key))) {
    // Container died without a result (killed, evicted, OOM): a classified
    // failure, never a silent success.
    return {
      schema: request.schema, attemptId: request.attemptId, fencing: request.fencing, kind: request.kind,
      status: "failed", failure: { class: "executor", retryable: true, detail: `container exited (${code}) without writing a result` },
    };
  }
  const result = await store.getJson(key);
  if (result.attemptId !== request.attemptId || result.fencing !== request.fencing) {
    return { ...result, status: "failed", failure: { class: "executor", retryable: true, detail: "stale result (fencing token mismatch)" } };
  }
  return result;
}
