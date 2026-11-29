// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Object store reached through the control plane's attempt-scoped callback
// endpoint. The executor never holds bucket credentials (ADR-0008): it can only
// read fixtures and write its own attempt's objects, through
//
//   GET  <base>/objects/<key>
//   PUT  <base>/objects/<key>
//
// authorized by a bearer token that is valid for one attempt and expires. The
// server decides which keys the token may touch and verifies content hashes for
// content-addressed prefixes.

import { createHash } from "node:crypto";

export class HttpStore {
  constructor(base, token, { fetchFn = fetch } = {}) {
    this.base = base.replace(/\/$/, "");
    this.token = token;
    this.fetch = fetchFn;
  }
  url(k) { return `${this.base}/objects/${k.split("/").map(encodeURIComponent).join("/")}`; }
  auth() { return { authorization: `Bearer ${this.token}` }; }

  async has(k) { const r = await this.fetch(this.url(k), { method: "HEAD", headers: this.auth() }); return r.ok; }
  async get(k) {
    const r = await this.fetch(this.url(k), { headers: this.auth() });
    if (!r.ok) throw new Error(`store: GET ${k}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }
  async getText(k) { return new TextDecoder().decode(await this.get(k)); }
  async getJson(k) { return JSON.parse(await this.getText(k)); }

  async put(k, data) {
    const body = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
    let last;
    for (let i = 0; i < 4; i++) {
      try {
        const r = await this.fetch(this.url(k), { method: "PUT", headers: { ...this.auth(), "content-type": "application/octet-stream" }, body });
        if (r.ok) return k;
        last = new Error(`store: PUT ${k}: HTTP ${r.status}`);
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break; // not retryable
      } catch (e) { last = e; }
      await new Promise((ok) => setTimeout(ok, 500 * 2 ** i));
    }
    throw last;
  }
  async putJson(k, value) { return this.put(k, JSON.stringify(value, null, 2) + "\n"); }

  async putCas(prefix, data) {
    const buf = Buffer.from(data);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const k = `${prefix}/${sha256}`;
    await this.put(k, buf);
    return { key: k, sha256, size: buf.length };
  }
  async getCas(prefix, sha256) {
    const buf = await this.get(`${prefix}/${sha256}`);
    const got = createHash("sha256").update(buf).digest("hex");
    if (got !== sha256) throw new Error(`store: ${prefix}/${sha256} is corrupt (sha256 ${got})`);
    return buf;
  }
}
