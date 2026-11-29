// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Test doubles for the Worker bindings, so the control-plane logic runs under
// plain `node --test` against real SQL:
//   D1        → node:sqlite, executing the real migration files
//   R2        → an in-memory map with get/put
//   Workflow  → records create / sendEvent / terminate calls

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));

export function makeD1() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(HERE, "..", "migrations");
  for (const f of readdirSync(dir).sort()) sqlite.exec(readFileSync(join(dir, f), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() { return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => stmt(sql), _sqlite: sqlite };
}

export function makeR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, value) {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value.buffer ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value);
      objects.set(key, bytes);
    },
    async get(key) {
      const b = objects.get(key);
      if (!b) return null;
      return { body: b, async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }, async text() { return new TextDecoder().decode(b); }, async json() { return JSON.parse(new TextDecoder().decode(b)); } };
    },
  };
}

export function makeWorkflowBinding() {
  const calls = [];
  const instances = new Map();
  return {
    calls, instances,
    async create({ id, params }) {
      if (instances.has(id)) throw new Error(`workflow (instance.already_exists) ${id}`);
      instances.set(id, { params, events: [], terminated: false });
      calls.push({ op: "create", id, params });
      return { id };
    },
    async get(id) {
      const inst = instances.get(id);
      if (!inst) throw new Error("instance.not_found");
      return {
        async sendEvent(e) { inst.events.push(e); calls.push({ op: "sendEvent", id, ...e }); },
        async terminate() { inst.terminated = true; calls.push({ op: "terminate", id }); },
        async status() { return { status: inst.terminated ? "terminated" : "running" }; },
      };
    },
  };
}

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

export function makeEnv(overrides = {}) {
  const operatorToken = "op-token-for-tests";
  return {
    DB: makeD1(),
    STAGING: makeR2(),
    IMPORT: makeWorkflowBinding(),
    OPERATOR_TOKENS: JSON.stringify({ [sha256(operatorToken)]: "alice" }),
    ATTEMPT_TOKEN_SECRET: "attempt-secret-for-tests",
    GITHUB_WEBHOOK_SECRET: "webhook-secret-for-tests",
    CATALOG_REPO: "userland-run/catalog",
    PUBLIC_URL: "https://factory.test",
    DAILY_IMPORTS_PER_ACTOR: "20",
    DAILY_IMPORTS_GLOBAL: "50",
    _operatorToken: operatorToken,
    ...overrides,
  };
}

export const req = (method, path, { token, body, headers = {} } = {}) =>
  new Request(`https://factory.test${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : typeof body === "string" ? body : JSON.stringify(body),
  });
