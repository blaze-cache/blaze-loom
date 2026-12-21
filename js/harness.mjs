/**
 * End-to-end JS harness for the flat raw ABI — the release module, no generated glue.
 *
 * Where `js/abi-check.mjs` pins the *contract* (export set, version, error codes), this
 * file proves the *data path*: a host instantiates the raw `.wasm`, allocates buffers in
 * linear memory, and round-trips real bytes through the cache:
 *
 *   open → set (a `Ref` handle and a 256-byte value covering every byte value) →
 *   get_sync (probe + read-back, byte-for-byte) → has → stats (7-field decode) →
 *   TTL expiry driven by `__blaze_tick` → delete → close
 *
 * Every operation follows the epoch contract: allocate *all* inputs, call exactly one
 * arena-touching export, read the results, repeat. Views are created from
 * `memory.buffer` at use time — a Rust allocation can grow linear memory, which detaches
 * older views, so nothing caches the buffer across an export call.
 *
 * Run: node js/harness.mjs [path/to/blaze_cache_wasm.wasm]
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const OK = 0;
const MISS = -1;
const CLOSED = -4;
const KIND_REF = 0;
const KIND_BYTES = 1;

/** The seven little-endian `u64` fields of the pinned 56-byte stats struct. */
const STATS_FIELDS = [
  'hits', 'misses', 'evictions', 'expirations', 'invalidations', 'size', 'capacity',
];

const path = resolve(
  process.argv[2] ?? 'target/wasm32-unknown-unknown/release/blaze_cache_wasm.wasm',
);
const bytes = await readFile(path);
const { instance } = await WebAssembly.instantiate(bytes, {});
const wasm = instance.exports;

// ── host helpers (the epoch contract in code) ──────────────────────────────────
const u8 = (ptr, len) => new Uint8Array(wasm.memory.buffer, ptr, len);
const u32 = (ptr) => new Uint32Array(wasm.memory.buffer, ptr, 1)[0];
const u64 = (ptr) => new BigUint64Array(wasm.memory.buffer, ptr, 1)[0];

/** Allocate `len` scratch bytes (the arena zeroes them; `0` is the OOM signal). */
function alloc(len) {
  const ptr = wasm.__blaze_arena_alloc(len);
  assert.notEqual(ptr, 0, `arena_alloc(${len}) must succeed`);
  return ptr;
}

/** Allocate scratch and copy `data` into it. */
function scratch(data) {
  const ptr = alloc(data.length);
  u8(ptr, data.length).set(data);
  return ptr;
}

/** Encode `{capacity, eviction}` as the plan's 8-byte little-endian config. */
function scratchConfig(capacity, eviction) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setUint32(0, capacity, true);
  new DataView(buf).setUint32(4, eviction, true);
  return scratch(new Uint8Array(buf));
}

/** Open a cache; returns its id (ids start at 1). */
function open(capacity) {
  return wasm.__blaze_cache_open(scratchConfig(capacity, 0), 8);
}

/** Set `key` to a `Ref` handle (kind 0) or bytes (kind 1), with optional TTL/tags. */
function set(id, keyBytes, { kind, ref = 0, value, ttlMs = 0n, tags = [] } = {}) {
  // All inputs in one epoch: tag buffer first, then key + value.
  const tagsFlat = [];
  for (const tag of tags) {
    const encoded = new TextEncoder().encode(tag);
    const len = new ArrayBuffer(4);
    new DataView(len).setUint32(0, encoded.byteLength, true);
    tagsFlat.push(new Uint8Array(len), encoded);
  }
  const tagsPtr = tagsFlat.length ? scratch(concat(tagsFlat)) : 0;
  const tagsLen = tagsFlat.length ? tagsFlat.reduce((n, p) => n + p.length, 0) : 0;

  const key = scratch(keyBytes);
  if (kind === KIND_BYTES) {
    const val = scratch(value);
    return wasm.__blaze_cache_set(id, key, keyBytes.length, kind, val, value.length, ttlMs, tagsPtr, tagsLen);
  }
  return wasm.__blaze_cache_set(id, key, keyBytes.length, kind, ref, 0, ttlMs, tagsPtr, tagsLen);
}

/** `get_sync` with a fresh key + output + length buffer; returns `{code, len, bytes}`. */
function get(id, keyBytes, outCap) {
  const key = scratch(keyBytes);
  const out = outCap > 0 ? alloc(outCap) : 0;
  const outCapActual = outCap > 0 ? outCap : 0;
  const lenPtr = alloc(4);
  const code = wasm.__blaze_cache_get_sync(
    id, key, keyBytes.length, out, outCapActual, lenPtr,
  );
  const len = u32(lenPtr);
  const value = code === OK && outCapActual > 0 ? u8(out, Math.min(len, outCapActual)).slice() : null;
  return { code, len, bytes: value };
}

/** `get_sync` in probe mode: only the length word is written. */
function probe(id, keyBytes) {
  const key = scratch(keyBytes);
  const lenPtr = alloc(4);
  const code = wasm.__blaze_cache_get_sync(id, key, keyBytes.length, 0, 0, lenPtr);
  return { code, len: u32(lenPtr) };
}

function has(id, keyBytes) {
  const key = scratch(keyBytes);
  return wasm.__blaze_cache_has(id, key, keyBytes.length);
}

function del(id, keyBytes) {
  const key = scratch(keyBytes);
  return wasm.__blaze_cache_delete(id, key, keyBytes.length);
}

/** Encode a list record of key byte arrays: `[count][offsets][payload]` (ADR-0007). */
function keyList(keys) {
  const payload = keys.reduce((n, k) => n + k.length, 0);
  const buf = new Uint8Array(4 + (keys.length + 1) * 4 + payload);
  const view = new DataView(buf.buffer);
  view.setUint32(0, keys.length, true);
  let off = 0;
  keys.forEach((k, i) => {
    view.setUint32(4 + i * 4, off, true);
    buf.set(k, 4 + (keys.length + 1) * 4 + off);
    off += k.length;
  });
  view.setUint32(4 + keys.length * 4, off, true);
  return buf;
}

/** `get_many` probe + read; returns each element as a copied byte array. */
function getMany(id, keys) {
  const record = keyList(keys);
  const probeKey = scratch(record);
  const lenPtr = alloc(4);
  let code = wasm.__blaze_cache_get_many(id, probeKey, record.length, 0, 0, lenPtr);
  assert.equal(code, OK, `get_many probe (${code})`);
  const len = u32(lenPtr);

  const keyPtr = scratch(record);
  const out = alloc(len);
  const lenPtr2 = alloc(4);
  code = wasm.__blaze_cache_get_many(id, keyPtr, record.length, out, len, lenPtr2);
  assert.equal(code, OK, `get_many read (${code})`);

  const view = new DataView(wasm.memory.buffer, out, len);
  const count = view.getUint32(0, true);
  const payload = out + 4 + (count + 1) * 4;
  const elements = [];
  for (let i = 0; i < count; i += 1) {
    const start = view.getUint32(4 + i * 4, true);
    const end = view.getUint32(4 + (i + 1) * 4, true);
    elements.push(new Uint8Array(wasm.memory.buffer, payload + start, end - start).slice());
  }
  return elements;
}

/** `has_many` / `delete_many`: `[count][u8 flags…]`; returns the flags. */
function flagsOf(id, keys, fn) {
  const record = keyList(keys);
  const keyPtr = scratch(record);
  const out = alloc(4 + keys.length);
  const lenPtr = alloc(4);
  const code = wasm[fn](id, keyPtr, record.length, out, 4 + keys.length, lenPtr);
  assert.equal(code, OK, `${fn} (${code})`);
  const count = u32(out);
  assert.equal(count, keys.length, `${fn} returns one flag per key`);
  return [...new Uint8Array(wasm.memory.buffer, out + 4, count)];
}

/** `set_many`: one entry-request element per entry; returns the per-entry status words. */
function setMany(id, entries) {
  const elements = entries.map((entry) => {
    const tagParts = (entry.tags ?? []).map((tag) => {
      const bytes = enc(tag);
      const word = new Uint8Array(4);
      new DataView(word.buffer).setUint32(0, bytes.length, true);
      return [word, bytes];
    });
    const tagsLen = tagParts.reduce((n, [word, bytes]) => n + word.length + bytes.length, 0);
    const tags = new Uint8Array(tagsLen);
    let tagAt = 0;
    for (const [word, bytes] of tagParts) {
      tags.set(word, tagAt);
      tagAt += word.length;
      tags.set(bytes, tagAt);
      tagAt += bytes.length;
    }
    const value = entry.kind === KIND_BYTES ? entry.value : new Uint8Array();
    const ttlMs = entry.ttlMs ?? 0n;
    const element = new Uint8Array(32 + entry.key.length + value.length + tagsLen);
    const view = new DataView(element.buffer);
    view.setUint32(0, entry.key.length, true);
    view.setUint32(4, entry.kind, true);
    view.setUint32(8, entry.kind === KIND_REF ? entry.ref : 0, true);
    view.setUint32(12, value.length, true);
    view.setUint32(16, Number(ttlMs & 0xffffffffn), true);
    view.setUint32(20, Number(ttlMs >> 32n), true);
    view.setUint32(24, (entry.tags ?? []).length, true);
    view.setUint32(28, tagsLen, true);
    let at = 32;
    element.set(entry.key, at);
    at += entry.key.length;
    element.set(value, at);
    at += value.length;
    element.set(tags, at);
    return element;
  });

  const record = keyList(elements);
  const requestPtr = scratch(record);
  const out = alloc(4 + entries.length * 4);
  const lenPtr = alloc(4);
  const code = wasm.__blaze_cache_set_many(
    id, requestPtr, record.length, out, 4 + entries.length * 4, lenPtr,
  );
  assert.equal(code, OK, `set_many (${code})`);
  const count = u32(out);
  return [...new Int32Array(wasm.memory.buffer, out + 4, count)];
}

// ── record helpers for the ids/tags group (ADR-0008) ─────────────────────────

const decoder = new TextDecoder();
const bytesAt = (ptr, len) => new Uint8Array(wasm.memory.buffer, ptr, len);

/** Run one record export with the probe/write protocol; returns the written range. */
function readRecord(call) {
  let lenPtr = alloc(4);
  let code = call(0, 0, lenPtr);
  assert.equal(code, OK, 'record probe');
  const len = u32(lenPtr);
  const out = alloc(len);
  lenPtr = alloc(4);
  code = call(out, len, lenPtr);
  assert.equal(code, OK, 'record write');
  return { ptr: out, len };
}

/** Decode a list record into element ranges (into wasm memory). */
function listViews(ptr, len) {
  const view = new DataView(wasm.memory.buffer, ptr, len);
  const count = view.getUint32(0, true);
  const payload = ptr + 4 + (count + 1) * 4;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const start = view.getUint32(4 + i * 4, true);
    const end = view.getUint32(4 + (i + 1) * 4, true);
    out.push({ ptr: payload + start, len: end - start });
  }
  return out;
}

/** Decode a Meta record; returns the meta plus the bytes consumed. */
function decodeMeta(ptr, len) {
  const view = new DataView(wasm.memory.buffer, ptr, len);
  const id = view.getUint32(0, true);
  const ttlMs = view.getUint32(4, true) === 1 ? view.getBigUint64(8, true) : null;
  const tagCount = view.getUint32(16, true);
  const keyLen = view.getUint32(20, true);
  let at = 24;
  const key = decoder.decode(bytesAt(ptr + at, keyLen));
  at += keyLen;
  const tags = [];
  for (let i = 0; i < tagCount; i += 1) {
    const tagLen = view.getUint32(at, true);
    at += 4;
    tags.push(decoder.decode(bytesAt(ptr + at, tagLen)));
    at += tagLen;
  }
  return { id, ttlMs, tags, key, consumed: at };
}

/** Decode an Entry record: Meta plus `[kind][value_len][value]`. */
function decodeEntry(ptr, len) {
  const meta = decodeMeta(ptr, len);
  const view = new DataView(wasm.memory.buffer, ptr + meta.consumed, len - meta.consumed);
  const kind = view.getUint32(0, true);
  const valueLen = view.getUint32(4, true);
  const value = kind === KIND_BYTES
    ? bytesAt(ptr + meta.consumed + 8, valueLen).slice()
    : view.getUint32(8, true);
  return { ...meta, kind, value };
}

function entryMeta(id, keyBytes) {
  const record = readRecord((out, cap, lenPtr) => {
    const key = scratch(keyBytes);
    return wasm.__blaze_cache_entry_meta(id, key, keyBytes.length, out, cap, lenPtr);
  });
  return decodeMeta(record.ptr, record.len);
}

function entryOf(id, keyBytes) {
  const record = readRecord((out, cap, lenPtr) => {
    const key = scratch(keyBytes);
    return wasm.__blaze_cache_entry(id, key, keyBytes.length, out, cap, lenPtr);
  });
  return decodeEntry(record.ptr, record.len);
}

function tagsOf(id, keyBytes) {
  const record = readRecord((out, cap, lenPtr) => {
    const key = scratch(keyBytes);
    return wasm.__blaze_cache_tags_of(id, key, keyBytes.length, out, cap, lenPtr);
  });
  return listViews(record.ptr, record.len).map((e) => decoder.decode(bytesAt(e.ptr, e.len)));
}

function hasTag(id, keyBytes, tag) {
  const key = scratch(keyBytes);
  const tagBytes = new TextEncoder().encode(tag);
  const tagPtr = scratch(tagBytes);
  return wasm.__blaze_cache_has_tag(id, key, keyBytes.length, tagPtr, tagBytes.length);
}

function keys(id) {
  const record = readRecord((out, cap, lenPtr) =>
    wasm.__blaze_cache_keys(id, out, cap, lenPtr),
  );
  return listViews(record.ptr, record.len).map((e) => decoder.decode(bytesAt(e.ptr, e.len)));
}

function keysWithTag(id, tag) {
  const tagBytes = new TextEncoder().encode(tag);
  const record = readRecord((out, cap, lenPtr) => {
    const tagPtr = scratch(tagBytes);
    return wasm.__blaze_cache_keys_with_tag(id, tagPtr, tagBytes.length, out, cap, lenPtr);
  });
  return listViews(record.ptr, record.len).map((e) => decoder.decode(bytesAt(e.ptr, e.len)));
}

function entriesMeta(id) {
  const record = readRecord((out, cap, lenPtr) =>
    wasm.__blaze_cache_entries_meta(id, out, cap, lenPtr),
  );
  return listViews(record.ptr, record.len).map((e) => decodeMeta(e.ptr, e.len));
}

/** `[u32 len][UTF-8 bytes]…` tag records, as the arena tag path expects. */
function flatTags(tags) {
  const encoder = new TextEncoder();
  const parts = tags.map((tag) => encoder.encode(tag));
  const total = parts.reduce((n, p) => n + 4 + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    new DataView(out.buffer).setUint32(off, part.length, true);
    off += 4;
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function invalidateTags(id, tags) {
  const tagsBuf = flatTags(tags);
  const record = readRecord((out, cap, lenPtr) => {
    const tagsPtr = tagsBuf.length ? scratch(tagsBuf) : 0;
    return wasm.__blaze_cache_invalidate_tags(id, tagsPtr, tagsBuf.length, out, cap, lenPtr);
  });
  return listViews(record.ptr, record.len).map((e) => decoder.decode(bytesAt(e.ptr, e.len)));
}

/** `drain_drops`: list of drop records. */
function drainDrops(id) {
  const record = readRecord((out, cap, lenPtr) =>
    wasm.__blaze_cache_drain_drops(id, out, cap, lenPtr),
  );
  return listViews(record.ptr, record.len).map((e) => {
    const view = new DataView(wasm.memory.buffer, e.ptr, e.len);
    const entryId = view.getUint32(0, true);
    const reason = view.getUint32(4, true);
    const kind = view.getUint32(8, true);
    const keyLen = view.getUint32(12, true);
    const valueLen = view.getUint32(16, true);
    let at = 20;
    const key = decoder.decode(bytesAt(e.ptr + at, keyLen));
    at += keyLen;
    const value = kind === KIND_BYTES
      ? bytesAt(e.ptr + at, valueLen).slice()
      : view.getUint32(at, true);
    return { id: entryId, reason, kind, key, value };
  });
}

/** `prune`: list of removed keys. */
function prune(id) {
  const record = readRecord((out, cap, lenPtr) =>
    wasm.__blaze_cache_prune(id, out, cap, lenPtr),
  );
  return listViews(record.ptr, record.len).map((e) => decoder.decode(bytesAt(e.ptr, e.len)));
}

/** Query filter record, version 1 (ADR-0008 C). */
function encodeQueryFilter(filter) {
  const encoder = new TextEncoder();
  const flags =
    (filter.prefix !== undefined ? 1 << 0 : 0) |
    (filter.tagsAny?.length ? 1 << 1 : 0) |
    (filter.tagsAll?.length ? 1 << 2 : 0) |
    (filter.tagsNone?.length ? 1 << 3 : 0) |
    (filter.ttlMinMs !== undefined ? 1 << 4 : 0) |
    (filter.ttlMaxMs !== undefined ? 1 << 5 : 0) |
    (filter.keys !== undefined ? 1 << 6 : 0) |
    (filter.cursor !== undefined ? 1 << 7 : 0) |
    (filter.withTotal ? 1 << 8 : 0);
  const sections = [];
  const pushStr = (value) => {
    const encoded = encoder.encode(value);
    const section = new Uint8Array(4 + encoded.length);
    new DataView(section.buffer).setUint32(0, encoded.length, true);
    section.set(encoded, 4);
    sections.push(section);
  };
  const pushList = (values) => {
    const list = keyList(values.map((value) => encoder.encode(value)));
    const section = new Uint8Array(4 + list.length);
    new DataView(section.buffer).setUint32(0, list.length, true);
    section.set(list, 4);
    sections.push(section);
  };
  if (flags & (1 << 0)) pushStr(filter.prefix);
  if (flags & (1 << 1)) pushList(filter.tagsAny);
  if (flags & (1 << 2)) pushList(filter.tagsAll);
  if (flags & (1 << 3)) pushList(filter.tagsNone);
  if (flags & (1 << 6)) pushList(filter.keys);
  if (flags & (1 << 7)) pushStr(filter.cursor);

  const out = new Uint8Array(32 + sections.reduce((n, s) => n + s.length, 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, flags, true);
  view.setUint32(8, filter.limit ?? 1, true);
  view.setUint32(12, 0, true);
  view.setFloat64(16, filter.ttlMinMs ?? 0, true);
  view.setFloat64(24, filter.ttlMaxMs ?? 0, true);
  let at = 32;
  for (const section of sections) {
    out.set(section, at);
    at += section.length;
  }
  return out;
}

function decodeQueryRow(ptr, len) {
  const view = new DataView(wasm.memory.buffer, ptr, len);
  let at = 0;
  const keyLen = view.getUint32(at, true);
  at += 4;
  const key = decoder.decode(bytesAt(ptr + at, keyLen));
  at += keyLen;
  const ttlPresent = view.getUint32(at, true);
  at += 4;
  const ttlMs = ttlPresent === 1 ? view.getFloat64(at, true) : null;
  at += 8;
  const tagCount = view.getUint32(at, true);
  at += 4;
  const tags = [];
  for (let i = 0; i < tagCount; i += 1) {
    const tagLen = view.getUint32(at, true);
    at += 4;
    tags.push(decoder.decode(bytesAt(ptr + at, tagLen)));
    at += tagLen;
  }
  assert.equal(at, len, 'the row is fully consumed');
  return { key, ttlMs, tags };
}

function decodeQueryPage(ptr, len) {
  const view = new DataView(wasm.memory.buffer, ptr, len);
  assert.equal(view.getUint32(0, true), 1, 'page version');
  const rowCount = view.getUint32(4, true);
  const totalPresent = view.getUint32(8, true) === 1;
  const total = view.getUint32(12, true);
  const cursorLen = view.getUint32(16, true);
  const rowsLen = view.getUint32(20, true);
  const rows = listViews(ptr + 24, rowsLen).map((e) => decodeQueryRow(e.ptr, e.len));
  assert.equal(rows.length, rowCount);
  const cursor = cursorLen === 0 ? null : decoder.decode(bytesAt(ptr + 24 + rowsLen, cursorLen));
  return { rows, nextCursor: cursor, total: totalPresent ? total : undefined };
}

function queryKeys(id, filter) {
  const record = encodeQueryFilter(filter);
  const page = readRecord((out, cap, lenPtr) => {
    const filterPtr = scratch(record);
    return wasm.__blaze_cache_query_keys(id, filterPtr, record.length, out, cap, lenPtr);
  });
  return decodeQueryPage(page.ptr, page.len);
}

function queryCount(id, filter) {
  const record = encodeQueryFilter(filter);
  const filterPtr = scratch(record);
  const out = alloc(4);
  assert.equal(wasm.__blaze_cache_query_count(id, filterPtr, record.length, out), OK);
  return u32(out);
}

/** Decode the 56-byte stats struct into a plain object of BigInts. */
function stats(id) {
  const buf = alloc(56);
  const code = wasm.__blaze_cache_stats(id, buf, 56);
  assert.equal(code, OK, `stats must succeed, got ${code}`);
  const out = {};
  STATS_FIELDS.forEach((name, i) => {
    out[name] = u64(buf + i * 8);
  });
  return out;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

const log = (step, detail) => console.log(`  ${step.padEnd(28)} ${detail}`);

// ── the round-trip ────────────────────────────────────────────────────────────
console.log(`harness: ${path}`);

// 0. the clock export exists and wasm starts frozen (no clock of its own — ADR-0002).
wasm.__blaze_tick(1_000);

// 1. open.
const id = open(8);
assert.ok(id > 0, `open must return an id, got ${id}`);
log('open', `id=${id} capacity=8`);

// 2. set a Ref handle and a 256-byte value covering every possible byte.
const REF_HANDLE = 0xdead_beef;
const REF_KEY = new TextEncoder().encode('ref-key');
const BLOB_KEY = new TextEncoder().encode('blob');
const BLOB = Uint8Array.from({ length: 256 }, (_, i) => i);

assert.equal(set(id, REF_KEY, { kind: KIND_REF, ref: REF_HANDLE }), OK, 'set a Ref');
assert.equal(
  set(id, BLOB_KEY, { kind: KIND_BYTES, value: BLOB, tags: ['binary', 'demo'] }),
  OK,
  'set bytes with tags',
);
log('set', `Ref(0x${REF_HANDLE.toString(16)}) + Bytes[${BLOB.length}] + 2 tags`);

// 3. get_sync: probe first (sizes the buffer), then a byte-for-byte read-back.
const refProbe = probe(id, REF_KEY);
assert.equal(refProbe.code, OK, 'probe the Ref key');
assert.equal(refProbe.len, 4, 'a Ref value is always 4 bytes');

const refGet = get(id, REF_KEY, 4);
assert.equal(refGet.code, OK, 'get the Ref value');
assert.deepEqual(
  [...refGet.bytes],
  [REF_HANDLE & 0xff, (REF_HANDLE >>> 8) & 0xff, (REF_HANDLE >>> 16) & 0xff, (REF_HANDLE >>> 24) & 0xff],
  'the Ref value round-trips as 4 little-endian bytes',
);
log('get_sync Ref', `len=${refGet.len} bytes=[${[...refGet.bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')}]`);

const blobProbe = probe(id, BLOB_KEY);
assert.equal(blobProbe.code, OK, 'probe the bytes key');
assert.equal(blobProbe.len, BLOB.length, 'the probe reports the stored length');

const blobGet = get(id, BLOB_KEY, BLOB.length);
assert.equal(blobGet.code, OK, 'get the bytes value');
assert.equal(blobGet.bytes.length, BLOB.length, 'the full value fits');
assert.deepEqual([...blobGet.bytes], [...BLOB], 'every one of the 256 byte values round-trips');
log('get_sync Bytes', `len=${blobGet.len}, byte-for-byte round-trip OK`);

// A too-small out buffer is BAD_ARG (the host resizes and retries) — and the probe
// above is exactly how it learns the size.
const tooSmall = get(id, BLOB_KEY, 8);
assert.equal(tooSmall.code, -2, 'an out buffer smaller than the value is BAD_ARG');
log('get_sync too small', 'BAD_ARG as pinned');

// 4. presence.
assert.equal(has(id, REF_KEY), OK, 'has: stored key');
assert.equal(has(id, new TextEncoder().encode('absent')), MISS, 'has: missing key');
log('has', 'present=OK, absent=MISS');

// 4b. observation-only reads: peek/ttl/touch move no hit counter and no SIEVE state.
const absent = new TextEncoder().encode('absent');
const peekProbe = (keyBytes) => {
  const key = scratch(keyBytes);
  const lenPtr = alloc(4);
  const code = wasm.__blaze_cache_peek(id, key, keyBytes.length, 0, 0, lenPtr);
  return { code, len: u32(lenPtr) };
};
assert.equal(peekProbe(REF_KEY).code, OK, 'peek: stored key');
assert.equal(peekProbe(REF_KEY).len, 4, 'peek: a Ref is 4 bytes');
assert.equal(peekProbe(absent).code, MISS, 'peek: missing key');

const ttlOf = (keyBytes) => {
  const key = scratch(keyBytes);
  const out = alloc(8);
  const code = wasm.__blaze_cache_ttl(id, key, keyBytes.length, out);
  return { code, ms: code === OK ? u64(out) : 0n };
};
let t = ttlOf(REF_KEY);
assert.equal(t.code, OK, 'ttl: permanent entry');
assert.equal(t.ms, 0xffffffffffffffffn, 'ttl: u64::MAX means never');
assert.equal(ttlOf(absent).code, MISS, 'ttl: missing key');

const touch = (keyBytes, ttlMs) => {
  const key = scratch(keyBytes);
  return ttlMs === undefined
    ? wasm.__blaze_cache_touch(id, key, keyBytes.length, 0, 0n)
    : wasm.__blaze_cache_touch(id, key, keyBytes.length, 1, BigInt(ttlMs));
};
assert.equal(touch(REF_KEY), OK, 'touch: mark visited');
assert.equal(touch(REF_KEY, 60_000), OK, 'touch: renew');
t = ttlOf(REF_KEY);
assert.equal(t.code, OK);
assert.ok(t.ms > 0n && t.ms !== 0xffffffffffffffffn, 'ttl: finite after renew');
assert.equal(touch(REF_KEY, 0), OK, 'touch: clear');
assert.equal(ttlOf(REF_KEY).ms, 0xffffffffffffffffn, 'ttl: permanent after clear');
assert.equal(touch(absent), MISS, 'touch: missing key');
log('peek/ttl/touch', 'observation-only; ttl MAX ⇄ finite; touch renews/clears');

// 5. stats: the seven pinned fields, decoded from linear memory.
//    hits = 2 probes + 2 read-backs + the too-small get's lookup (the engine counts the
//    hit before the write fails); misses = 0 because `has` is a pure probe.
let s = stats(id);
log('stats', STATS_FIELDS.map((f) => `${f}=${s[f]}`).join(' '));
assert.equal(s.capacity, 8n, 'capacity is the configured entry count');
assert.equal(s.size, 2n, 'two live entries');
assert.equal(s.hits, 5n, 'four successful lookups + the too-small get');
assert.equal(s.misses, 0n, 'has is a pure probe and nothing has missed yet');
assert.equal(s.evictions, 0n, 'capacity was never exceeded');
assert.equal(s.expirations, 0n, 'nothing has expired yet');

// 6. TTL expiry, driven entirely by the host clock: tick before every time-dependent
// call (wasm has no clock of its own).
const TTL_KEY = new TextEncoder().encode('ttl-key');
wasm.__blaze_tick(1_000); // t = 1000 ms
assert.equal(set(id, TTL_KEY, { kind: KIND_REF, ref: 7, ttlMs: 500n }), OK, 'set with ttl=500ms');
assert.equal(ttlOf(TTL_KEY).code, OK, 'ttl: finite entry');
assert.ok(ttlOf(TTL_KEY).ms <= 500n, 'ttl is bounded by the deadline just set');
wasm.__blaze_tick(1_600); // t = 1600 ms > 1500 ms deadline
const expiredGet = probe(id, TTL_KEY);
assert.equal(expiredGet.code, MISS, 'the entry is gone after its deadline');
assert.equal(has(id, TTL_KEY), MISS, 'has agrees: expired');
log('TTL expiry', 'tick(1000) → set(ttl=500) → tick(1600) → MISS');

// The lazy expiry reclaimed it: size is back to two, expirations counted once.
s = stats(id);
assert.equal(s.size, 2n, 'the expired entry was reclaimed');
assert.equal(s.expirations, 1n, 'exactly one expiration');
assert.equal(s.hits, 5n, 'the expired probe counted as a miss, not a hit');
assert.equal(s.misses, 1n, 'only the expired probe counted as a miss');
log('stats after TTL', STATS_FIELDS.map((f) => `${f}=${s[f]}`).join(' '));

// 7. delete, then everything on the id is gone.
assert.equal(del(id, REF_KEY), OK, 'delete a stored key');
assert.equal(del(id, REF_KEY), MISS, 'delete again is a miss');
assert.equal(probe(id, REF_KEY).code, MISS, 'the key is gone');
log('delete', 'stored=OK, again=MISS, gone=MISS');

s = stats(id);
log('stats after delete', STATS_FIELDS.map((f) => `${f}=${s[f]}`).join(' '));
assert.equal(s.size, 1n, 'only the blob entry is left');
assert.equal(s.invalidations, 1n, 'the successful delete counted one invalidation');
assert.ok(s.misses >= 2n, `the misses so far are counted, got ${s.misses}`);

// 7b. batch group: one boundary crossing for many keys (ADR-0007 list records).
const enc = (text) => new TextEncoder().encode(text);
const K1 = enc('batch-1');
const K2 = enc('batch-2');
const GONE = enc('batch-missing');
assert.equal(set(id, K1, { kind: KIND_REF, ref: 11 }), OK);
assert.equal(set(id, K2, { kind: KIND_REF, ref: 22 }), OK);

const many = getMany(id, [K1, K2, GONE]);
assert.equal(many.length, 3, 'one element per key');
const el = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
assert.equal(el(many[0]).getUint32(0, true), 1, 'present');
assert.equal(el(many[0]).getUint32(4, true), KIND_REF, 'kind');
assert.equal(el(many[0]).getUint32(8, true), 4, 'a Ref is 4 bytes');
assert.equal(el(many[0]).getUint32(12, true), 11, 'handle round-trips');
assert.equal(el(many[1]).getUint32(12, true), 22, 'order is preserved');
assert.equal(el(many[2]).getUint32(0, true), 0, 'a miss is present=0');

assert.deepEqual(flagsOf(id, [K1, K2, GONE], '__blaze_cache_has_many'), [1, 1, 0]);
assert.deepEqual(flagsOf(id, [K1, K2, GONE], '__blaze_cache_delete_many'), [1, 1, 0]);
assert.equal(has(id, K1), MISS, 'delete_many removed the key');
assert.deepEqual(flagsOf(id, [K1], '__blaze_cache_delete_many'), [0], 'again is a miss');
log('batch', 'get_many kinds + misses; has_many/delete_many flags');

// set_many: Ref + Bytes in one crossing, tags and TTL included.
const K3 = enc('batch-3');
const K4 = enc('batch-4');
assert.deepEqual(
  setMany(id, [
    { key: K3, kind: KIND_REF, ref: 33, tags: ['bulk'] },
    { key: K4, kind: KIND_BYTES, value: Uint8Array.from([9, 8, 7]), ttlMs: 60_000n },
  ]),
  [0, 0],
  'every entry succeeds',
);
const refetched = getMany(id, [K3, K4]);
assert.equal(el(refetched[0]).getUint32(12, true), 33, 'Ref handle round-trips');
assert.equal(el(refetched[1]).getUint32(4, true), KIND_BYTES, 'kind round-trips');
assert.equal(el(refetched[1]).getUint32(8, true), 3);
assert.deepEqual([...refetched[1].slice(12)], [9, 8, 7], 'bytes round-trip');
log('set_many', 'Ref + Bytes + tags + ttl in one crossing');

// 7c. ids + tags: metadata, by-id, enumeration and invalidation.
assert.equal(wasm.__blaze_cache_enable_ids(id), OK, 'enable ids');
const blobMeta = entryMeta(id, BLOB_KEY);
assert.equal(blobMeta.key, 'blob');
assert.deepEqual(blobMeta.tags, ['binary', 'demo']);
assert.equal(blobMeta.ttlMs, null);
assert.ok(blobMeta.id > 0, 'entries get stable ids');

assert.deepEqual(tagsOf(id, BLOB_KEY), ['binary', 'demo']);
assert.equal(hasTag(id, BLOB_KEY, 'binary'), OK);
assert.equal(hasTag(id, BLOB_KEY, 'nope'), MISS);
assert.ok(keys(id).includes('blob'));
assert.deepEqual(keysWithTag(id, 'binary'), ['blob']);

const blobEntry = entryOf(id, BLOB_KEY);
assert.equal(blobEntry.kind, KIND_BYTES);
assert.deepEqual([...blobEntry.value], [...BLOB]);
assert.ok(entriesMeta(id).length >= 1);

// Metadata-only entries: the value lives on the JS side, keyed by the returned id.
const metaKey = enc('meta-entry');
const metaOut = alloc(4);
const metaTags = flatTags(['meta']);
const metaKeyPtr = scratch(metaKey);
const metaTagsPtr = scratch(metaTags);
const metaCode = wasm.__blaze_cache_set_meta(
  id, metaKeyPtr, metaKey.length, 60_000n, metaTagsPtr, metaTags.length, metaOut,
);
assert.equal(metaCode, OK, 'set_meta');
const metaId = u32(metaOut);
assert.equal(wasm.__blaze_cache_get_by_id(id, metaId), OK);
assert.equal(wasm.__blaze_cache_peek_by_id(id, metaId), OK);
assert.equal(wasm.__blaze_cache_has_by_id(id, metaId), OK);
assert.equal(wasm.__blaze_cache_has_by_id(id, metaId + 999), MISS);
assert.ok(keysWithTag(id, 'meta').includes('meta-entry'));

const missesBefore = stats(id).misses;
assert.equal(wasm.__blaze_cache_record_miss(id), OK);
assert.equal(stats(id).misses, missesBefore + 1n, 'record_miss counts one miss');

// Batch metadata: two entries, one crossing.
const metaKeys = [enc('meta-a'), enc('meta-b')];
const metaElements = metaKeys.map((k) => {
  const element = new Uint8Array(20 + k.length);
  new DataView(element.buffer).setUint32(0, k.length, true);
  element.set(k, 20);
  return element;
});
const metaReq = keyList(metaElements);
const metaReqPtr = scratch(metaReq);
const metaIdsOut = alloc(4 + metaKeys.length * 4);
const metaLenPtr = alloc(4);
assert.equal(
  wasm.__blaze_cache_set_many_meta(
    id, metaReqPtr, metaReq.length, metaIdsOut, 4 + metaKeys.length * 4, metaLenPtr,
  ),
  OK,
);
assert.equal(u32(metaIdsOut), metaKeys.length);
for (let i = 0; i < metaKeys.length; i += 1) {
  const entryId = new DataView(wasm.memory.buffer).getUint32(metaIdsOut + 4 + i * 4, true);
  assert.equal(wasm.__blaze_cache_has_by_id(id, entryId), OK, `meta id ${entryId} is live`);
}

// Tag invalidation removes entries and reports their keys.
assert.deepEqual(invalidateTags(id, ['demo']), ['blob']);
assert.equal(has(id, BLOB_KEY), MISS);
assert.ok(!keys(id).includes('blob'));
log('ids + tags', 'meta/batch-meta, by-id, keys/tags, invalidation');

// 7d. bytes copy, drop log, stats extras and lifecycle.
const bytesCopy = get(id, K4, 3);
assert.equal(bytesCopy.code, OK);
assert.deepEqual([...bytesCopy.bytes], [9, 8, 7], 'an owned bytes copy round-trips');

assert.equal(wasm.__blaze_cache_set_drop_tracking(id, 1), OK);
const DROP_KEY = enc('drop-me');
assert.equal(set(id, DROP_KEY, { kind: KIND_REF, ref: 5, ttlMs: 100n }), OK);
wasm.__blaze_tick(3_000);
assert.equal(probe(id, DROP_KEY).code, MISS, 'the entry expired');
const drops = drainDrops(id);
assert.equal(drops.length, 1, 'one engine-initiated drop');
assert.equal(drops[0].key, 'drop-me');
assert.equal(drops[0].reason, 1, 'expired');
assert.equal(drops[0].kind, KIND_REF);
assert.equal(drops[0].value, 5, 'the dropped Ref handle');
assert.deepEqual(drainDrops(id), [], 'the log drains once');
assert.equal(wasm.__blaze_cache_set_drop_tracking(id, 0), OK);

const sizeOut = alloc(4);
assert.equal(wasm.__blaze_cache_size(id, sizeOut), OK);
assert.equal(u32(sizeOut), Number(stats(id).size), 'size agrees with stats');
const capacityOut = alloc(4);
assert.equal(wasm.__blaze_cache_capacity(id, capacityOut), OK);
assert.equal(u32(capacityOut), 8, 'capacity is the configured entry count');

assert.equal(wasm.__blaze_cache_reset_stats(id), OK);
const zeroed = stats(id);
for (const field of ['hits', 'misses', 'evictions', 'expirations', 'invalidations']) {
  assert.equal(zeroed[field], 0n, `reset_stats zeroed ${field}`);
}

const PRUNE_KEY = enc('prune-me');
assert.equal(set(id, PRUNE_KEY, { kind: KIND_REF, ref: 6, ttlMs: 100n }), OK);
wasm.__blaze_tick(4_000);
assert.deepEqual(prune(id), ['prune-me'], 'prune reports the expired key');
assert.deepEqual(prune(id), [], 'nothing left to prune');

assert.equal(wasm.__blaze_cache_clear(id), OK);
assert.deepEqual(keys(id), [], 'clear removed every entry');
log('drops/prune/clear', 'drop log, size/capacity, reset, prune, clear');

// 7e. query: the engine's indexed metadata pages.
assert.equal(wasm.__blaze_cache_enable_indexes(id), OK);
const Q1 = enc('user:1');
const Q2 = enc('user:2');
const Q3 = enc('post:1');
assert.equal(set(id, Q1, { kind: KIND_REF, ref: 101, tags: ['user'] }), OK);
assert.equal(set(id, Q2, { kind: KIND_REF, ref: 102, tags: ['user'] }), OK);
assert.equal(set(id, Q3, { kind: KIND_REF, ref: 201 }), OK);

const allPage = queryKeys(id, { limit: 10, withTotal: true });
assert.deepEqual(allPage.rows.map((r) => r.key), ['post:1', 'user:1', 'user:2']);
assert.equal(allPage.nextCursor, null);
assert.equal(allPage.total, 3);

const page1 = queryKeys(id, { limit: 2 });
assert.deepEqual(page1.rows.map((r) => r.key), ['post:1', 'user:1']);
assert.equal(page1.nextCursor, 'user:1');
const page2 = queryKeys(id, { limit: 2, cursor: page1.nextCursor });
assert.deepEqual(page2.rows.map((r) => r.key), ['user:2']);
assert.equal(page2.nextCursor, null);

assert.deepEqual(
  queryKeys(id, { prefix: 'user:', limit: 10 }).rows.map((r) => r.key),
  ['user:1', 'user:2'],
);
assert.equal(queryKeys(id, { tagsAll: ['user'], limit: 10 }).rows.length, 2);
assert.equal(queryKeys(id, { tagsNone: ['user'], limit: 10 }).rows.length, 1);
assert.equal(queryCount(id, { prefix: 'user:' }), 2);

// Query without indexes is the pinned INDEXES_DISABLED code.
const plain = open(4);
const filter = encodeQueryFilter({ limit: 1 });
const filterPtr = scratch(filter);
const countOut = alloc(4);
assert.equal(wasm.__blaze_cache_query_count(plain, filterPtr, filter.length, countOut), -6);
assert.equal(wasm.__blaze_cache_close(plain), OK);
log('query', 'indexed pages, cursor, tags, total, INDEXES_DISABLED');

// 8. the generation export is readable from JS and moves on every mutation.
const genBefore = wasm.__blaze_generation(id);
assert.equal(typeof genBefore, 'bigint', 'generation is a u64 (BigInt in JS)');
assert.ok(genBefore > 1n, `generation must have moved past 1, got ${genBefore}`);
assert.equal(wasm.__blaze_generation(9999), 0n, 'an unknown id reports 0');
log('generation', `id=${genBefore}, unknown=0`);

// 9. close consumes the id.
assert.equal(wasm.__blaze_cache_close(id), OK, 'close');
assert.equal(wasm.__blaze_cache_close(id), CLOSED, 'double close is CLOSED');
assert.equal(set(id, REF_KEY, { kind: KIND_REF, ref: 1 }), CLOSED, 'set on a closed id');
assert.equal(probe(id, REF_KEY).code, CLOSED, 'get on a closed id');
assert.equal(wasm.__blaze_generation(id), genBefore + 1n, 'close bumped the generation');
log('close', `CLOSED after close; generation=${wasm.__blaze_generation(id)}`);

console.log('harness: PASS — Ref + bytes round-tripped with no generated glue');
