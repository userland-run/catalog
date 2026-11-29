// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Canonical JSON + sha256 for the import factory. Portable: uses only WebCrypto
// and standard globals, so the same module runs in Node and in a Worker.
//
// The canonical form is RFC 8785 (JCS) for the value space the factory uses:
// object members sorted by UTF-16 code units, no insignificant whitespace,
// ECMAScript number and string serialization. It is byte-identical to
// tools/lib/manifest.mjs `canonicalize` (asserted in tools/test/run.mjs).
// Non-finite numbers are rejected instead of being silently written as null.

const isSkippable = (v) => v === undefined || typeof v === "function" || typeof v === "symbol";

export function canonicalize(value) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonicalize: non-finite number");
  if (typeof value === "bigint") throw new Error("canonicalize: bigint is not JSON");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => (isSkippable(v) ? "null" : canonicalize(v))).join(",") + "]";
  const keys = Object.keys(value).filter((k) => !isSkippable(value[k])).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** sha256 of bytes (Uint8Array/ArrayBuffer) or of a string's UTF-8 encoding, as lowercase hex. */
export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/** sha256 over the canonical JSON form of `value`. */
export async function hashCanonical(value) {
  return sha256Hex(canonicalize(value));
}

export const isSha256 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const isSha1 = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
