// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Minimal, bounded archive readers for static evidence: gzip, tar (ustar, pax,
// GNU long names) and zip (stored + deflate). Read-only and never executed.
// Portable: DecompressionStream only (Workers, Node >= 18, browsers).

const dec = new TextDecoder();

export class ArchiveLimit extends Error {
  constructor(m) { super(m); this.name = "ArchiveLimit"; this.code = "archive-limit"; }
}

async function inflate(bytes, format, maxBytes) {
  const ds = new DecompressionStream(format);
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* */ } throw new ArchiveLimit(`decompressed size exceeds ${maxBytes} bytes`); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export const gunzip = (bytes, maxBytes = 256 * 1024 * 1024) => inflate(bytes, "gzip", maxBytes);

const cstr = (b, off, len) => { let e = off; const end = off + len; while (e < end && b[e] !== 0) e++; return dec.decode(b.subarray(off, e)); };
const octal = (b, off, len) => parseInt(cstr(b, off, len).trim() || "0", 8);

/**
 * Iterate a tar archive. Yields { name, type: "file"|"dir"|"symlink"|"other", data }.
 * @param {Uint8Array} t
 */
export function* tarEntries(t) {
  let off = 0, longName = null, pax = null;
  while (off + 512 <= t.length) {
    const h = t.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const flag = String.fromCharCode(h[156] || 48);
    const prefix = cstr(h, 345, 155);
    let name = cstr(h, 0, 100);
    if (prefix && dec.decode(h.subarray(257, 262)) === "ustar") name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = t.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (flag === "L") { longName = cstr(data, 0, data.length); continue; }
    if (flag === "x") { pax = parsePax(data); continue; }
    if (flag === "g") continue;
    if (pax?.path) name = pax.path;
    if (longName) name = longName;
    longName = null; pax = null;
    const type = flag === "0" || flag === "\0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : "other";
    yield { name, type, data };
  }
}

function parsePax(d) {
  const out = {}; let i = 0;
  const s = dec.decode(d);
  while (i < s.length) {
    const sp = s.indexOf(" ", i);
    if (sp < 0) break;
    const len = parseInt(s.slice(i, sp), 10);
    if (!(len > 0)) break;
    const rec = s.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Read selected entries of a zip archive.
 * @param {Uint8Array} z
 * @param {(name: string) => boolean} want   which entries to extract
 * @param {object} lim  { maxEntryBytes, maxTotalBytes }
 * @returns {Promise<{ names: string[], files: Map<string, Uint8Array> }>} all entry names, and the wanted contents
 */
export async function zipRead(z, want, { maxEntryBytes = 4 * 1024 * 1024, maxTotalBytes = 64 * 1024 * 1024 } = {}) {
  const dv = new DataView(z.buffer, z.byteOffset, z.byteLength);
  let eocd = -1;
  for (let i = z.length - 22; i >= Math.max(0, z.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-central-directory record)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const names = []; const files = new Map(); let total = 0;
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(z.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    names.push(name);
    if (name.endsWith("/") || !want(name)) continue;
    if (usize > maxEntryBytes) continue; // too large to be worth scanning (generated data)
    total += usize;
    if (total > maxTotalBytes) throw new ArchiveLimit(`zip contents exceed ${maxTotalBytes} bytes`);
    const lnlen = dv.getUint16(local + 26, true), lxlen = dv.getUint16(local + 28, true);
    const start = local + 30 + lnlen + lxlen;
    const raw = z.subarray(start, start + csize);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, await inflate(raw, "deflate-raw", maxEntryBytes));
  }
  return { names, files };
}

export const text = (bytes) => dec.decode(bytes);

/**
 * Keep only the compressed bytes of the wanted entries of a zip (copied, so
 * the original buffer can be freed) and inflate them on demand. A Go module
 * zip is mostly docs and test data; this keeps memory to its Go sources.
 * @returns {{ names: string[], read: (name: string, maxBytes?: number) => Promise<Uint8Array|null> }}
 */
export function zipSlim(z, want) {
  const dv = new DataView(z.buffer, z.byteOffset, z.byteLength);
  let eocd = -1;
  for (let i = z.length - 22; i >= Math.max(0, z.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-central-directory record)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(z.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith("/") || !want(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    entries.set(name, { method, usize, bytes: z.slice(start, start + csize) });
  }
  return {
    names: [...entries.keys()],
    async read(name, maxBytes = 4 * 1024 * 1024) {
      const e = entries.get(name);
      if (!e || e.usize > maxBytes) return null;
      return e.method === 0 ? e.bytes : e.method === 8 ? inflate(e.bytes, "deflate-raw", maxBytes) : null;
    },
  };
}
