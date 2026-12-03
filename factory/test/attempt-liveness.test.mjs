// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Attempt liveness: heartbeats, heartbeat expiry, and the container-exit record.
// A dead or hung executor must end its attempt within minutes, never as a
// success, and never by overwriting a result that was already recorded.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as db from "../src/db.mjs";
import { makeD1 } from "./helpers.mjs";

async function setup() {
  const DB = makeD1();
  const { row } = await db.createOrGetImport(DB, { requestKey: "a".repeat(64), source: "cargo:jsonxf@1.1.1", actor: "op", policyVersion: "balanced-v1@1", options: {} });
  const id = `${row.id}-q0-g1`;
  await db.scheduleAttempt(DB, { id, importId: row.id, kind: "qualify", fencing: 1 }, 1500);
  await db.markAttemptRunning(DB, id, 1);
  return { DB, importId: row.id, id };
}
const later = (s) => new Date(Date.now() + s * 1000).toISOString();

test("a running attempt with a recent heartbeat is left alone", async () => {
  const { DB, importId, id } = await setup();
  assert.equal(await db.heartbeat(DB, id, 1), true);
  assert.deepEqual(await db.expireLeases(DB, importId, later(60)), []);
  assert.equal((await db.getAttempt(DB, id)).status, "running");
});

test("a running attempt whose heartbeat stops is failed long before its lease", async () => {
  const { DB, importId, id } = await setup();
  await db.heartbeat(DB, id, 1);
  // Lease is 1500 s; silence of grace + 10 s is enough.
  assert.deepEqual(await db.expireLeases(DB, importId, later(db.HEARTBEAT_GRACE_SECONDS + 10)), [id]);
  const a = await db.getAttempt(DB, id);
  assert.equal(a.status, "failed");
  assert.equal(a.retryable, 1);
  assert.match(a.failure_detail, /no heartbeat/);
});

test("a stale fencing token cannot heartbeat", async () => {
  const { DB, id } = await setup();
  assert.equal(await db.heartbeat(DB, id, 2), false);
});

test("a container that dies with its attempt open fails it with the exit code", async () => {
  const { DB, id } = await setup();
  assert.equal(await db.recordContainerExit(DB, id, 1, 137), true);
  const a = await db.getAttempt(DB, id);
  assert.equal(a.status, "failed");
  assert.equal(a.retryable, 1);
  assert.match(a.failure_detail, /exit 137: out of memory/);
});

test("a clean exit after the result was recorded changes nothing", async () => {
  const { DB, id } = await setup();
  assert.equal(await db.recordAttemptResult(DB, { attemptId: id, fencing: 1, status: "built" }), "accepted");
  assert.equal(await db.recordContainerExit(DB, id, 1, 0), false);
  assert.equal((await db.getAttempt(DB, id)).status, "built");
});

test("an exit reported for an older generation is ignored", async () => {
  const { DB, id } = await setup();
  assert.equal(await db.recordContainerExit(DB, id, 2, 1), false);
  assert.equal((await db.getAttempt(DB, id)).status, "running");
});
