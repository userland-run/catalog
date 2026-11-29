// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Authentication for the import factory.
//
//   Operators      Bearer tokens. The Worker stores only sha256 hashes, in the
//                  OPERATOR_TOKENS secret: {"<sha256 hex>": "<actor name>"}.
//                  v1.1 is operator-only (ADR-0013): there is no public write path.
//
//   Executors      Attempt-scoped tokens, HMAC-SHA256 over
//                  "<attemptId>.<fencing>.<expiry>" with ATTEMPT_TOKEN_SECRET.
//                  A token authorizes one attempt's object reads/writes and its
//                  result callback until it expires — nothing else. Executors
//                  never see bucket credentials or any release secret (ADR-0008).
//
//   GitHub         Webhooks are verified with X-Hub-Signature-256.
//
// All comparisons are constant-time. Portable (WebCrypto only).

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function sha256Hex(s) { return hex(await crypto.subtle.digest("SHA-256", typeof s === "string" ? enc.encode(s) : s)); }

/** Constant-time string comparison (compares HMACs of both, so length does not leak either). */
export async function safeEqual(a, b) {
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [x, y] = await Promise.all([crypto.subtle.sign("HMAC", key, enc.encode(String(a))), crypto.subtle.sign("HMAC", key, enc.encode(String(b)))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, enc.encode(msg));
}

const bearer = (request) => {
  const h = request.headers.get("authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
};

/** @returns {Promise<string|null>} the operator's actor name, or null */
export async function authenticateOperator(request, env) {
  const token = bearer(request);
  if (!token || !env.OPERATOR_TOKENS) return null;
  let table;
  try { table = JSON.parse(env.OPERATOR_TOKENS); } catch { return null; }
  const digest = await sha256Hex(token);
  for (const [h, actor] of Object.entries(table)) {
    if (await safeEqual(h, digest)) return typeof actor === "string" && actor ? actor : null;
  }
  return null;
}

export async function mintAttemptToken(env, attemptId, fencing, ttlSeconds) {
  if (!env.ATTEMPT_TOKEN_SECRET) throw new Error("ATTEMPT_TOKEN_SECRET is not configured");
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = `${attemptId}.${fencing}.${exp}`;
  return `${body}.${b64url(await hmac(env.ATTEMPT_TOKEN_SECRET, body))}`;
}

/** @returns {Promise<{attemptId:string, fencing:number}|null>} */
export async function verifyAttemptToken(env, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!token || !env.ATTEMPT_TOKEN_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [attemptId, fencingStr, expStr, sig] = parts;
  const body = `${attemptId}.${fencingStr}.${expStr}`;
  if (!(await safeEqual(sig, b64url(await hmac(env.ATTEMPT_TOKEN_SECRET, body))))) return null;
  const exp = Number(expStr), fencing = Number(fencingStr);
  if (!Number.isInteger(exp) || !Number.isInteger(fencing) || exp < nowSeconds) return null;
  return { attemptId, fencing };
}

export const attemptBearer = bearer;

/** Verify a GitHub webhook body against X-Hub-Signature-256. */
export async function verifyGithubSignature(env, bodyText, header) {
  if (!env.GITHUB_WEBHOOK_SECRET || !header || !header.startsWith("sha256=")) return false;
  return safeEqual(header.slice(7), hex(await hmac(env.GITHUB_WEBHOOK_SECRET, bodyText)));
}
