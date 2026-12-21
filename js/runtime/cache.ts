/**
 * `BlazeCache` — the typed runtime over the flat ABI (ADR-0005).
 *
 * Epoch discipline (arena.rs "Epoch contract"), enforced here and nowhere else:
 * every operation allocates **all** of its inputs, calls **exactly one** arena-touching
 * export, then reads results. Live `BlazeBytesView`s are materialized before the first
 * allocation of the next operation, so the arena can recycle without corrupting them.
 *
 * The host clock is driven by `tick()` before every call that can expire entries
 * (wasm has no clock of its own — ADR-0002).
 */
import type {
  BlazeCache as BlazeCacheApi,
  BlazeCacheClass,
  BlazeCacheOptions,
  CreateBlazeCacheOptions,
  DropEvent,
  Entry,
  EntryMeta,
  GetOptions,
  KeyInput,
  QueryFilter,
  QueryKeysPage,
  QueryRow,
  SetOptions,
  Stats,
  StatsField,
  ValueInput,
  WasmSource,
} from '../../generated/api.js';
import { KINDS, STATS_FIELDS } from '../../generated/bindings.mjs';
import type { FlatExports } from '../../generated/bindings.d.mts';
import { instantiate } from './instantiate.ts';
import { LoomError, throwFlat, throwIfAborted } from './errors.ts';
import { decodeKey, encodeKey, keyId } from './keys.ts';
import { RefStore } from './handles.ts';
import { BlazeBytesView } from './view.ts';

/** Wire codes the runtime branches on (the rest go through `throwFlat`). */
const OK = 0;
const MISS = -1;

/** Default entry capacity when `open` gets none (the engine clamps `0` to `1`). */
const DEFAULT_CAPACITY = 1024;

/** Monotonic ms — `performance.now()` where it exists, `Date.now()` otherwise. */
const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/** Decoder for tag and key strings coming back from wasm. */
const utf8Decode = new TextDecoder();

/**
 * What the runtime recorded for a key's value (ADR-0005's kind split) — for `ref`
 * entries the owning handle too, so it can be released when the engine stops
 * holding it (delete, overwrite, expiry/eviction discovered as a miss).
 */
type Stored =
  | { kind: 'ref'; handle: number }
  | { kind: 'bytes' };

/** Copy every live view out of the arena (idempotent; views become JS-owned snapshots). */
function materializeViews(live: Set<BlazeBytesView>): void {
  if (live.size === 0) return;
  for (const view of live) view.materialize();
  live.clear();
}

/** Allocate `len` arena bytes after materializing every live view (see `view.ts`). */
function allocRaw(wasm: FlatExports, live: Set<BlazeBytesView>, len: number): number {
  materializeViews(live);
  const ptr = wasm.__blaze_arena_alloc(len);
  if (ptr === 0) throw new LoomError('Oom', `arena allocation of ${len} bytes failed`);
  return ptr;
}

/** Encode a list record of already-encoded keys: `[count][offsets][payload]` (ADR-0007). */
function encodeList(encoded: Uint8Array[]): Uint8Array {
  const payload = encoded.reduce((sum, key) => sum + key.length, 0);
  const out = new Uint8Array(4 + (encoded.length + 1) * 4 + payload);
  const view = new DataView(out.buffer);
  view.setUint32(0, encoded.length, true);
  let offset = 0;
  for (let i = 0; i < encoded.length; i += 1) {
    view.setUint32(4 + i * 4, offset, true);
    out.set(encoded[i]!, 4 + (encoded.length + 1) * 4 + offset);
    offset += encoded[i]!.length;
  }
  view.setUint32(4 + encoded.length * 4, offset, true);
  return out;
}

/** Byte-wise equality for cached scratch comparisons. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** Encoded key plus its canonical map identity (the UTF-8 string, ADR-0009). */
type KeyBytes = { kb: Uint8Array; idKey: string };

/** Bounded cache of encoded string keys; encoding is pure, so it is shared per module. */
const ENCODED_KEY_CACHE_MAX = 4096;
const encodedKeyCache = new Map<string, Uint8Array>();

/** Encode a key and derive the identity the runtime's maps use. */
function keyBytes(key: KeyInput): KeyBytes {
  if (typeof key === 'string') {
    let kb = encodedKeyCache.get(key);
    if (kb === undefined) {
      kb = encodeKey(key);
      if (encodedKeyCache.size >= ENCODED_KEY_CACHE_MAX) encodedKeyCache.clear();
      encodedKeyCache.set(key, kb);
    }
    return { kb, idKey: key };
  }
  return { kb: key, idKey: keyId(key) };
}

/** A `DataView` rebuilt only when `memory.buffer` changes (`memory.grow` swaps it). */
class MemoryView {
  private view: DataView | null = null;
  private readonly memory: WebAssembly.Memory;

  constructor(memory: WebAssembly.Memory) {
    this.memory = memory;
  }

  get(): DataView {
    const buffer = this.memory.buffer;
    if (this.view === null || this.view.buffer !== buffer) this.view = new DataView(buffer);
    return this.view;
  }
}

/** The flat tag record `[u32 byte_len][UTF-8 bytes]…` (schema `alias Tags`), or `null`. */
function encodeTags(tags: string[]): Uint8Array | null {
  if (tags.length === 0) return null;
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const tag of tags) {
    const encoded = encoder.encode(tag);
    const lenWord = new Uint8Array(4);
    new DataView(lenWord.buffer).setUint32(0, encoded.length, true);
    parts.push(lenWord, encoded);
    total += 4 + encoded.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/** Encode a Query filter record, version 1 (ADR-0008 C). */
function encodeQueryFilter(filter: Omit<QueryFilter, 'limit'> & { limit?: number }): Uint8Array {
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

  const sections: Uint8Array[] = [];
  const pushStr = (value: string): void => {
    const encoded = encoder.encode(value);
    const section = new Uint8Array(4 + encoded.length);
    new DataView(section.buffer).setUint32(0, encoded.length, true);
    section.set(encoded, 4);
    sections.push(section);
  };
  const pushList = (values: string[]): void => {
    const list = encodeList(values.map((value) => encoder.encode(value)));
    const section = new Uint8Array(4 + list.length);
    new DataView(section.buffer).setUint32(0, list.length, true);
    section.set(list, 4);
    sections.push(section);
  };
  if (flags & (1 << 0)) pushStr(filter.prefix!);
  if (flags & (1 << 1)) pushList(filter.tagsAny!);
  if (flags & (1 << 2)) pushList(filter.tagsAll!);
  if (flags & (1 << 3)) pushList(filter.tagsNone!);
  if (flags & (1 << 6)) pushList(filter.keys!);
  if (flags & (1 << 7)) pushStr(filter.cursor!);

  const sectionBytes = sections.reduce((sum, section) => sum + section.length, 0);
  const out = new Uint8Array(32 + sectionBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1, true); // version
  view.setUint32(4, flags, true);
  view.setUint32(8, filter.limit ?? 1, true);
  view.setUint32(12, 0, true); // reserved
  view.setFloat64(16, filter.ttlMinMs ?? 0, true);
  view.setFloat64(24, filter.ttlMaxMs ?? 0, true);
  let at = 32;
  for (const section of sections) {
    out.set(section, at);
    at += section.length;
  }
  return out;
}

/**
 * Persistent key scratch over `__blaze_scratch_reserve` (the wasm side never resets it).
 *
 * One per wasm module: the Rust scratch is one `thread_local` per instance, so two JS
 * encoders would let one cache's "last key" vouch for bytes another cache overwrote
 * (the same hazard the monorepo's `KeyScratch` documents). Encodes each distinct key once;
 * the absolute offset survives `memory.grow`, only the byte view is rebuilt.
 */
class KeyScratch {
  enabled = false;
  private readonly wasm: FlatExports;
  private base = 0;
  private cap = 0;
  private last: Uint8Array | null = null;

  constructor(wasm: FlatExports) {
    this.wasm = wasm;
    this.enabled = typeof wasm.__blaze_scratch_reserve === 'function';
  }

  /** Encode `key` into the persistent scratch; returns its address and length. */
  encode(key: Uint8Array): { ptr: number; len: number } {
    if (this.last !== null && sameBytes(this.last, key)) {
      return { ptr: this.base, len: key.length };
    }
    if (key.length > this.cap) {
      const ptr = this.wasm.__blaze_scratch_reserve(key.length);
      if (ptr === 0) {
        throw new LoomError('Oom', `key scratch reservation of ${key.length} bytes failed`);
      }
      this.base = ptr;
      this.cap = key.length;
    }
    new Uint8Array(this.wasm.memory.buffer, this.base, key.length).set(key);
    this.last = key.slice(); // a copy: the caller may reuse its array
    return { ptr: this.base, len: key.length };
  }
}

/**
 * Flat tag scratch over `__blaze_tag_scratch_reserve`: `[u32 len][UTF-8 bytes]…`, encoded
 * once per distinct tag list. Same per-module sharing rule as {@link KeyScratch}.
 */
class TagScratch {
  enabled = false;
  private readonly wasm: FlatExports;
  private base = 0;
  private cap = 0;
  private len = 0;
  private last: string | null = null;
  private readonly encoder = new TextEncoder();

  constructor(wasm: FlatExports) {
    this.wasm = wasm;
    this.enabled = typeof wasm.__blaze_tag_scratch_reserve === 'function';
  }

  /** Encode `tags`; returns the flat buffer's address and length. */
  encode(tags: string[]): { ptr: number; len: number } {
    const cacheKey = tags.length === 1 ? `1:${tags[0]}` : JSON.stringify(tags);
    if (cacheKey === this.last) return { ptr: this.base, len: this.len };

    const parts = tags.map((tag) => this.encoder.encode(tag));
    const total = parts.reduce((sum, part) => sum + 4 + part.length, 0);
    if (total > this.cap) {
      const ptr = this.wasm.__blaze_tag_scratch_reserve(total);
      if (ptr === 0) {
        throw new LoomError('Oom', `tag scratch reservation of ${total} bytes failed`);
      }
      this.base = ptr;
      this.cap = total;
    }
    const view = new Uint8Array(this.wasm.memory.buffer, this.base, total);
    const table = new DataView(view.buffer, view.byteOffset, view.byteLength);
    let at = 0;
    for (const part of parts) {
      table.setUint32(at, part.length, true);
      at += 4;
      view.set(part, at);
      at += part.length;
    }
    this.len = total;
    this.last = cacheKey;
    return { ptr: this.base, len: total };
  }
}

/** One scratch pair per wasm module (see {@link KeyScratch} for why it is shared). */
const scratchByModule = new WeakMap<FlatExports, { key: KeyScratch; tag: TagScratch }>();

function scratchesFor(wasm: FlatExports): { key: KeyScratch; tag: TagScratch } {
  let pair = scratchByModule.get(wasm);
  if (pair === undefined) {
    pair = { key: new KeyScratch(wasm), tag: new TagScratch(wasm) };
    scratchByModule.set(wasm, pair);
  }
  return pair;
}

/** Decode a list record into element byte ranges, validating it (ADR-0007). */
function decodeList(
  memory: WebAssembly.Memory,
  ptr: number,
  len: number,
): { ptr: number; len: number }[] {
  if (len < 4) throw new LoomError('BadArg', 'malformed list record: missing count');
  const view = new DataView(memory.buffer, ptr, len);
  const count = view.getUint32(0, true);
  const tableEnd = 4 + (count + 1) * 4;
  if (tableEnd > len) throw new LoomError('BadArg', 'malformed list record: truncated table');
  const payload = ptr + tableEnd;
  const payloadLen = len - tableEnd;
  const out: { ptr: number; len: number }[] = [];
  let previous = 0;
  for (let i = 0; i < count; i += 1) {
    const start = view.getUint32(4 + i * 4, true);
    const end = view.getUint32(4 + (i + 1) * 4, true);
    if (start < previous || start > end || end > payloadLen) {
      throw new LoomError('BadArg', 'malformed list record: bad offsets');
    }
    out.push({ ptr: payload + start, len: end - start });
    previous = start;
  }
  return out;
}

export class BlazeCache implements BlazeCacheApi {
  private readonly wasm: FlatExports;
  private readonly id: number;
  private readonly live: Set<BlazeBytesView>;
  private readonly keyScratch: KeyScratch;
  private readonly tagScratch: TagScratch;
  private readonly data: MemoryView;
  private readonly refs = new RefStore();
  private readonly kinds = new Map<string, Stored>();
  /** `true` once any deadline was ever set; until then the clock tick is skipped. */
  private ttlSeen = false;

  private constructor(wasm: FlatExports, id: number, live: Set<BlazeBytesView>) {
    this.wasm = wasm;
    this.id = id;
    this.live = live;
    const scratches = scratchesFor(wasm);
    this.keyScratch = scratches.key;
    this.tagScratch = scratches.tag;
    this.data = new MemoryView(wasm.memory);
  }

  /** Instantiate `source`, verify the ABI, and open a cache with `options.capacity`. */
  static async open(source: WasmSource, options: BlazeCacheOptions = {}): Promise<BlazeCache> {
    const { wasm } = await instantiate(
      source,
      options.expectedAbi !== undefined ? { expectedAbi: options.expectedAbi } : {},
    );
    return BlazeCache.fromWasm(wasm, options);
  }

  /**
   * Open a cache on an already-instantiated module — one wasm instance can host many
   * caches. The arena is shared, which is why every operation materializes live views
   * before it allocates, even for a different cache id.
   */
  static fromWasm(wasm: FlatExports, options: BlazeCacheOptions = {}): BlazeCache {
    const capacity = options.capacity ?? DEFAULT_CAPACITY;
    if (!Number.isInteger(capacity) || capacity < 0) {
      throw new LoomError('BadArg', 'capacity must be a non-negative integer');
    }
    const cfg = new Uint8Array(8);
    new DataView(cfg.buffer).setUint32(0, capacity, true);
    new DataView(cfg.buffer).setUint32(4, 0, true); // eviction = 0 → Sieve (schema enum)
    const live = new Set<BlazeBytesView>();
    const ptr = allocRaw(wasm, live, 8);
    new Uint8Array(wasm.memory.buffer, ptr, 8).set(cfg);
    const id = wasm.__blaze_cache_open(ptr, 8);
    if (id < 0) throwFlat(id, 'open');
    return new BlazeCache(wasm, id, live);
  }

  // ── epoch helpers ───────────────────────────────────────────────────────────

  private alloc(len: number): number {
    return allocRaw(this.wasm, this.live, len);
  }

  /** Snapshot live views before a mutation (which may allocate nothing on the raw path). */
  private materializeViews(): void {
    materializeViews(this.live);
  }

  /** Copy `bytes` into the arena; all scratch for one op is allocated before its export. */
  private scratch(bytes: Uint8Array): number {
    const ptr = this.alloc(bytes.length);
    if (bytes.length > 0) {
      new Uint8Array(this.wasm.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return ptr;
  }

  /** Drive the host clock (ADR-0002) before a call that can expire entries. */
  private tick(): void {
    // With no deadline ever set, time cannot affect any operation: skip the JS clock read
    // and the wasm call entirely. Once a TTL has been seen this stays on (conservative
    // when a deadline was cleared again).
    if (!this.ttlSeen) return;
    this.wasm.__blaze_tick(now());
  }

  // ── reads (shared by getSync / getBytes) ────────────────────────────────────

  /**
   * A read discovered the engine no longer holds the key (TTL expiry or capacity
   * eviction): reclaim the runtime's record so its `Ref` handle is not leaked.
   */
  private forget(idKey: string): void {
    const stored = this.kinds.get(idKey);
    if (stored === undefined) return;
    if (stored.kind === 'ref') this.refs.release(stored.handle);
    this.kinds.delete(idKey);
  }

  /**
   * Probe then read, in two epochs (the probe sizes the out buffer). Returns the raw
   * discrimination the kind split needs: a miss, a `Ref` handle, or a live bytes view.
   *
   * `observe` selects `peek` (no hit counter, no SIEVE visit) instead of `get`: the wire
   * format is identical, only the engine bookkeeping differs. When the key scratch is
   * available, reads go through `get_raw` so a repeated key is encoded once.
   */
  private readRaw(input: KeyBytes, observe = false): 'miss' | { handle: number } | { view: BlazeBytesView } {
    const { kb, idKey } = input;
    const raw = !observe && this.keyScratch.enabled;
    const read = observe
      ? this.wasm.__blaze_cache_peek
      : raw
        ? this.wasm.__blaze_cache_get_raw
        : this.wasm.__blaze_cache_get_sync;
    const keyInput = (): { ptr: number; len: number } =>
      raw ? this.keyScratch.encode(kb) : { ptr: this.scratch(kb), len: kb.length };
    const label = observe ? 'peek' : 'get';
    const stored = this.kinds.get(idKey);

    // Fast path: a Ref value is exactly 4 bytes, so the probe would only learn "4".
    if (!observe && stored?.kind === 'ref') {
      const key = keyInput();
      const region = this.alloc(8); // value + length word in one allocation
      const code = read(this.id, key.ptr, key.len, region, 4, region + 4);
      if (code === OK) {
        return { handle: this.data.get().getUint32(region, true) };
      }
      if (code === MISS) {
        this.forget(idKey);
        return 'miss';
      }
      // Otherwise fall through: the recorded kind was stale, the probe re-discovers it.
    }

    // Epoch 1: probe for the value length.
    const key = keyInput();
    const lenPtr = this.alloc(4);
    let code = read(this.id, key.ptr, key.len, 0, 0, lenPtr);
    if (code === MISS) {
      this.forget(idKey);
      return 'miss';
    }
    if (code < 0) throwFlat(code, label);
    const len = this.data.get().getUint32(lenPtr, true);

    // Epoch 2: the first alloc recycles epoch 1 — `len` was already read. Value and
    // length word share one allocation.
    const key2 = keyInput();
    const region = this.alloc(len + 4);
    const out = region;
    const lenPtr2 = region + len;
    code = read(this.id, key2.ptr, key2.len, out, len, lenPtr2);
    if (code === MISS) {
      this.forget(idKey); // expired between the two probes
      return 'miss';
    }
    if (code < 0) throwFlat(code, label);

    if (stored === undefined) {
      // Impossible through this class: `set` is the only writer and it records the entry.
      throw new LoomError('BadArg', 'stored value kind is unknown to the runtime');
    }
    if (stored.kind === 'ref') {
      const handle = this.data.get().getUint32(out, true);
      return { handle };
    }
    const view = new BlazeBytesView(
      this.wasm.memory,
      () => this.wasm.__blaze_generation(this.id),
      out,
      len,
    );
    this.live.add(view);
    return { view };
  }

  /** A byte range of wasm memory, read at use time (the buffer may have been swapped). */
  private bytesAt(range: { ptr: number; len: number }): Uint8Array {
    return new Uint8Array(this.wasm.memory.buffer, range.ptr, range.len);
  }

  /**
   * The probe/write protocol of ADR-0007 for one record export.
   *
   * `attempt` allocates its own inputs and calls the export with the given out buffer;
   * it runs twice (probe, then write). Returns `null` when the export reports `MISS`.
   */
  private readRecord(
    label: string,
    attempt: (out: number, cap: number, lenPtr: number) => number,
  ): { ptr: number; len: number } | null {
    let lenPtr = this.alloc(4);
    let code = attempt(0, 0, lenPtr);
    if (code === MISS) return null;
    if (code < 0) throwFlat(code, label);

    const len = this.data.get().getUint32(lenPtr, true);
    const out = this.alloc(len);
    lenPtr = this.alloc(4);
    code = attempt(out, len, lenPtr);
    if (code === MISS) return null;
    if (code < 0) throwFlat(code, label);
    return { ptr: out, len };
  }

  /** Decode a Meta record (ADR-0008); returns the meta and the bytes it consumed. */
  private decodeMeta(ptr: number, len: number): { meta: EntryMeta; consumed: number } {
    if (len < 24) throw new LoomError('BadArg', 'malformed meta record');
    const view = new DataView(this.wasm.memory.buffer, ptr, len);
    const id = view.getUint32(0, true);
    const ttlPresent = view.getUint32(4, true);
    const ttlMs = ttlPresent === 1 ? Number(view.getBigUint64(8, true)) : null;
    const tagCount = view.getUint32(16, true);
    const keyLen = view.getUint32(20, true);
    let at = 24;
    if (at + keyLen > len) throw new LoomError('BadArg', 'malformed meta record: key');
    const key = decodeKey(new Uint8Array(this.wasm.memory.buffer, ptr + at, keyLen));
    at += keyLen;
    const tags: string[] = [];
    for (let i = 0; i < tagCount; i += 1) {
      if (at + 4 > len) throw new LoomError('BadArg', 'malformed meta record: tag');
      const tagLen = view.getUint32(at, true);
      at += 4;
      if (at + tagLen > len) throw new LoomError('BadArg', 'malformed meta record: tag');
      tags.push(utf8Decode.decode(new Uint8Array(this.wasm.memory.buffer, ptr + at, tagLen)));
      at += tagLen;
    }
    return { meta: { key, id, ttlMs, tags }, consumed: at };
  }

  /** Decode an Entry record: the Meta record plus `[kind][value_len][value]`. */
  private decodeEntry(ptr: number, len: number): Entry {
    const { meta, consumed } = this.decodeMeta(ptr, len);
    const rest = len - consumed;
    if (rest < 8) throw new LoomError('BadArg', 'malformed entry record: value');
    const view = new DataView(this.wasm.memory.buffer, ptr + consumed, rest);
    const kind = view.getUint32(0, true);
    const valueLen = view.getUint32(4, true);
    if (rest !== 8 + valueLen) throw new LoomError('BadArg', 'malformed entry record: value length');
    const valuePtr = ptr + consumed + 8;
    const value =
      kind === KINDS.Ref
        ? this.refs.get(this.data.get().getUint32(valuePtr, true))
        : new Uint8Array(this.wasm.memory.buffer, valuePtr, valueLen).slice();
    return { ...meta, value };
  }

  // ── public API (schema `resource Cache`, lowered per ADR-0005) ──────────────

  getSync<T>(key: KeyInput): T | undefined {
    this.tick();
    const result = this.readRaw(keyBytes(key));
    if (result === 'miss') return undefined;
    if ('handle' in result) return this.refs.get(result.handle) as T;
    throw new LoomError('BadArg', 'key holds Bytes — call getBytes() instead of getSync()');
  }

  getBytes(key: KeyInput): BlazeBytesView | undefined {
    this.tick();
    const result = this.readRaw(keyBytes(key));
    if (result === 'miss') return undefined;
    if ('view' in result) return result.view;
    throw new LoomError('BadArg', 'key holds a Ref (object) — call get()/getSync() instead of getBytes()');
  }

  /** Like `getSync`, but observation-only: no hit counter, no SIEVE visit. */
  peek<T>(key: KeyInput): T | undefined {
    this.tick();
    const result = this.readRaw(keyBytes(key), true);
    if (result === 'miss') return undefined;
    if ('handle' in result) return this.refs.get(result.handle) as T;
    throw new LoomError('BadArg', 'key holds Bytes — call peekBytes() instead of peek()');
  }

  /** Like `getBytes`, but observation-only: no hit counter, no SIEVE visit. */
  peekBytes(key: KeyInput): BlazeBytesView | undefined {
    this.tick();
    const result = this.readRaw(keyBytes(key), true);
    if (result === 'miss') return undefined;
    if ('view' in result) return result.view;
    throw new LoomError('BadArg', 'key holds a Ref (object) — call peek() instead of peekBytes()');
  }

  /**
   * Remaining TTL: `undefined` = absent/expired, `null` = no deadline, number = ms left.
   * Metadata-only: no hit counter, no SIEVE visit.
   */
  ttl(key: KeyInput): number | null | undefined {
    this.tick();
    const { kb, idKey } = keyBytes(key);
    const keyPtr = this.scratch(kb);
    const out = this.alloc(8);
    const code = this.wasm.__blaze_cache_ttl(this.id, keyPtr, kb.length, out);
    if (code === MISS) {
      this.forget(idKey); // absent or expired
      return undefined;
    }
    if (code < 0) throwFlat(code, 'ttl');
    const ms = this.data.get().getBigUint64(out, true);
    // u64::MAX is the schema's `Never` sentinel (blaze-v2.loom, `enum Ttl`).
    return ms === 0xffffffffffffffffn ? null : Number(ms);
  }

  /**
   * Renew (`ttlMs > 0`), clear (`ttlMs = 0`) or leave (`ttlMs` omitted) the deadline and
   * mark the entry visited. Returns `false` when the key is absent or expired.
   */
  touch(key: KeyInput, options: { ttlMs?: number } = {}): boolean {
    const { ttlMs } = options;
    if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs < 0)) {
      throw new LoomError('BadArg', 'ttlMs must be a non-negative integer');
    }
    if (ttlMs !== undefined && ttlMs > 0) this.ttlSeen = true;
    this.tick();
    const { kb, idKey } = keyBytes(key);
    const keyPtr = this.scratch(kb);
    const code = this.wasm.__blaze_cache_touch(
      this.id,
      keyPtr,
      kb.length,
      ttlMs === undefined ? 0 : 1,
      BigInt(ttlMs ?? 0),
    );
    if (code === OK) return true;
    if (code === MISS) {
      this.forget(idKey); // absent or expired
      return false;
    }
    throwFlat(code, 'touch');
  }

  // ── batch (ADR-0007 list records) ──────────────────────────────────────────

  /**
   * One boundary crossing for many keys. Returns per-key raw results: a miss, a `Ref`
   * handle, or a live bytes view.
   */
  private readMany(
    inputs: KeyBytes[],
  ): ('miss' | { handle: number } | { view: BlazeBytesView })[] {
    if (inputs.length === 0) return [];
    this.tick();
    const record = encodeList(inputs.map((input) => input.kb));

    // Epoch 1: probe for the result length.
    let keyPtr = this.scratch(record);
    let lenPtr = this.alloc(4);
    let code = this.wasm.__blaze_cache_get_many(this.id, keyPtr, record.length, 0, 0, lenPtr);
    if (code < 0) throwFlat(code, 'getMany');
    const len = this.data.get().getUint32(lenPtr, true);

    // Epoch 2: the first alloc recycles epoch 1.
    keyPtr = this.scratch(record);
    const out = this.alloc(len);
    lenPtr = this.alloc(4);
    code = this.wasm.__blaze_cache_get_many(this.id, keyPtr, record.length, out, len, lenPtr);
    if (code < 0) throwFlat(code, 'getMany');

    const elements = decodeList(this.wasm.memory, out, len);
    if (elements.length !== inputs.length) {
      throw new LoomError('BadArg', 'getMany returned the wrong element count');
    }
    return elements.map((element) => {
      if (element.len < 12) throw new LoomError('BadArg', 'malformed getMany element');
      const data = new DataView(this.wasm.memory.buffer, element.ptr, element.len);
      if (data.getUint32(0, true) === 0) return 'miss';
      const kind = data.getUint32(4, true);
      const valueLen = data.getUint32(8, true);
      if (element.len !== 12 + valueLen) {
        throw new LoomError('BadArg', 'malformed getMany element length');
      }
      if (kind === KINDS.Ref) return { handle: data.getUint32(12, true) };
      if (kind === KINDS.Bytes) {
        const view = new BlazeBytesView(
          this.wasm.memory,
          () => this.wasm.__blaze_generation(this.id),
          element.ptr + 12,
          valueLen,
        );
        this.live.add(view);
        return { view };
      }
      throw new LoomError('BadArg', `unknown stored value kind ${kind}`);
    });
  }

  /** Batch `getSync`: one crossing, `(T | undefined)[]` in input order. */
  getMany<T>(keys: KeyInput[]): (T | undefined)[] {
    const inputs = keys.map(keyBytes);
    return this.readMany(inputs).map((result, i) => {
      if (result === 'miss') {
        this.forget(inputs[i]!.idKey);
        return undefined;
      }
      if ('handle' in result) return this.refs.get(result.handle) as T;
      throw new LoomError('BadArg', 'a key holds Bytes — call getManyBytes() instead');
    });
  }

  /** Batch `getBytes`: one crossing, `(BlazeBytesView | undefined)[]` in input order. */
  getManyBytes(keys: KeyInput[]): (BlazeBytesView | undefined)[] {
    const inputs = keys.map(keyBytes);
    return this.readMany(inputs).map((result, i) => {
      if (result === 'miss') {
        this.forget(inputs[i]!.idKey);
        return undefined;
      }
      if ('view' in result) return result.view;
      throw new LoomError('BadArg', 'a key holds a Ref (object) — call getMany() instead');
    });
  }

  /** Batch `has`: one crossing, `boolean[]` in input order. */
  hasMany(keys: KeyInput[]): boolean[] {
    this.tick();
    const inputs = keys.map(keyBytes);
    const record = encodeList(inputs.map((input) => input.kb));
    const keyPtr = this.scratch(record);
    const out = this.alloc(4 + inputs.length);
    const lenPtr = this.alloc(4);
    const code = this.wasm.__blaze_cache_has_many(
      this.id, keyPtr, record.length, out, 4 + inputs.length, lenPtr,
    );
    if (code < 0) throwFlat(code, 'hasMany');
    const count = this.data.get().getUint32(out, true);
    if (count !== inputs.length) {
      throw new LoomError('BadArg', 'hasMany returned the wrong element count');
    }
    const flags = new Uint8Array(this.wasm.memory.buffer, out + 4, inputs.length);
    return Array.from(flags, (flag, i) => {
      if (flag === 0) this.forget(inputs[i]!.idKey);
      return flag !== 0;
    });
  }

  /** Batch `delete`: one crossing, `boolean[]` in input order. */
  deleteMany(keys: KeyInput[]): boolean[] {
    this.tick();
    const inputs = keys.map(keyBytes);
    const record = encodeList(inputs.map((input) => input.kb));
    const keyPtr = this.scratch(record);
    const out = this.alloc(4 + inputs.length);
    const lenPtr = this.alloc(4);
    const code = this.wasm.__blaze_cache_delete_many(
      this.id, keyPtr, record.length, out, 4 + inputs.length, lenPtr,
    );
    if (code < 0) throwFlat(code, 'deleteMany');
    const count = this.data.get().getUint32(out, true);
    if (count !== inputs.length) {
      throw new LoomError('BadArg', 'deleteMany returned the wrong element count');
    }
    const flags = new Uint8Array(this.wasm.memory.buffer, out + 4, inputs.length);
    return Array.from(flags, (flag, i) => {
      const idKey = inputs[i]!.idKey;
      if (flag === 0) {
        this.forget(idKey);
        return false;
      }
      const stored = this.kinds.get(idKey);
      if (stored?.kind === 'ref') this.refs.release(stored.handle);
      this.kinds.delete(idKey);
      return true;
    });
  }

  /**
   * Batch `set`: one crossing, per-entry status. The whole request is validated before
   * anything is stored; a failing entry throws after the successful ones were applied.
   */
  setMany(
    entries: { key: KeyInput; value: ValueInput; ttlMs?: number; tags?: string[] }[],
  ): void {
    if (entries.length === 0) return;
    this.tick();
    const encoder = new TextEncoder();

    // Validate and encode before allocating any Ref handle: a rejected entry must not leak.
    const prepared = entries.map((entry) => {
      const ttlMs = entry.ttlMs ?? 0;
      if (!Number.isInteger(ttlMs) || ttlMs < 0) {
        throw new LoomError('BadArg', 'ttlMs must be a non-negative integer');
      }
      if (ttlMs > 0) this.ttlSeen = true;
      if (entry.value === undefined) {
        throw new LoomError('BadArg', 'cannot store undefined; use null');
      }
      const { kb, idKey } = keyBytes(entry.key);
      return {
        key: kb,
        idKey,
        tags: (entry.tags ?? []).map((tag) => encoder.encode(tag)),
        ttlMs,
        bytes: entry.value instanceof Uint8Array ? entry.value : null,
        value: entry.value,
      };
    });

    const stored: Stored[] = prepared.map((entry) =>
      entry.bytes !== null
        ? { kind: 'bytes' }
        : { kind: 'ref', handle: this.refs.alloc(entry.value) },
    );

    const elements = prepared.map((entry, i) => {
      const s = stored[i]!;
      const tagBytes = entry.tags.reduce((n, tag) => n + 4 + tag.length, 0);
      const element = new Uint8Array(
        32 + entry.key.length + (entry.bytes?.length ?? 0) + tagBytes,
      );
      const view = new DataView(element.buffer);
      view.setUint32(0, entry.key.length, true);
      view.setUint32(4, s.kind === 'ref' ? KINDS.Ref : KINDS.Bytes, true);
      view.setUint32(8, s.kind === 'ref' ? s.handle : 0, true);
      view.setUint32(12, entry.bytes?.length ?? 0, true);
      view.setUint32(16, entry.ttlMs >>> 0, true); // ttl, low word
      view.setUint32(20, Math.floor(entry.ttlMs / 2 ** 32), true); // ttl, high word
      view.setUint32(24, entry.tags.length, true);
      view.setUint32(28, tagBytes, true);
      let at = 32;
      element.set(entry.key, at);
      at += entry.key.length;
      if (entry.bytes !== null) {
        element.set(entry.bytes, at);
        at += entry.bytes.length;
      }
      for (const tag of entry.tags) {
        view.setUint32(at, tag.length, true);
        at += 4;
        element.set(tag, at);
        at += tag.length;
      }
      return element;
    });

    const request = encodeList(elements);
    const requestPtr = this.scratch(request);
    const out = this.alloc(4 + entries.length * 4);
    const lenPtr = this.alloc(4);
    const code = this.wasm.__blaze_cache_set_many(
      this.id, requestPtr, request.length, out, 4 + entries.length * 4, lenPtr,
    );

    const releaseNew = (): void => {
      for (const s of stored) if (s.kind === 'ref') this.refs.release(s.handle);
    };
    if (code < 0) {
      releaseNew();
      throwFlat(code, 'setMany');
    }
    const count = this.data.get().getUint32(out, true);
    if (count !== entries.length) {
      releaseNew();
      throw new LoomError('BadArg', 'setMany returned the wrong element count');
    }

    const statuses = new DataView(this.wasm.memory.buffer, out + 4, entries.length * 4);
    let failure = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const s = stored[i]!;
      const status = statuses.getInt32(i * 4, true);
      if (status < 0) {
        if (s.kind === 'ref') this.refs.release(s.handle);
        failure = failure === 0 ? status : failure;
        continue;
      }
      const idKey = prepared[i]!.idKey;
      const previous = this.kinds.get(idKey);
      if (previous?.kind === 'ref') this.refs.release(previous.handle);
      this.kinds.set(idKey, s);
    }
    if (failure !== 0) throwFlat(failure, 'setMany');
  }

  // ── ids (ADR-0008) ──────────────────────────────────────────────────────────

  /** Turn on the stable-id index; by-id lookups need it. */
  enableIds(): void {
    const code = this.wasm.__blaze_cache_enable_ids(this.id);
    if (code < 0) throwFlat(code, 'enableIds');
  }

  /**
   * Store metadata only and return the stable id. The value is owned by the caller
   * (`Map<id, V>`); `get`/`getBytes` on this key throw until a value is written normally.
   */
  setMeta(key: KeyInput, options: SetOptions = {}): number {
    const { ttlMs = 0, tags = [] } = options;
    if (!Number.isInteger(ttlMs) || ttlMs < 0) {
      throw new LoomError('BadArg', 'ttlMs must be a non-negative integer');
    }
    if (ttlMs > 0) this.ttlSeen = true;
    this.tick();
    this.materializeViews(); // inserts can evict entries, which bumps the generation
    const { kb } = keyBytes(key);
    const tagsBuf = encodeTags(tags);
    const tagsPtr = tagsBuf !== null ? this.scratch(tagsBuf) : 0;
    const keyPtr = this.scratch(kb);
    const out = this.alloc(4);
    const code = this.wasm.__blaze_cache_set_meta(
      this.id, keyPtr, kb.length, BigInt(ttlMs), tagsPtr, tagsBuf?.length ?? 0, out,
    );
    if (code < 0) throwFlat(code, 'setMeta');
    return this.data.get().getUint32(out, true);
  }

  /** Batch form of {@link setMeta}: one crossing, one id per entry. */
  setManyMeta(entries: { key: KeyInput; ttlMs?: number; tags?: string[] }[]): number[] {
    if (entries.length === 0) return [];
    this.tick();
    this.materializeViews();
    const elements = entries.map((entry) => {
      const ttlMs = entry.ttlMs ?? 0;
      if (!Number.isInteger(ttlMs) || ttlMs < 0) {
        throw new LoomError('BadArg', 'ttlMs must be a non-negative integer');
      }
      if (ttlMs > 0) this.ttlSeen = true;
      const { kb: key } = keyBytes(entry.key);
      const tags = encodeTags(entry.tags ?? []) ?? new Uint8Array();
      const element = new Uint8Array(20 + key.length + tags.length);
      const view = new DataView(element.buffer);
      view.setUint32(0, key.length, true);
      view.setUint32(4, ttlMs >>> 0, true);
      view.setUint32(8, Math.floor(ttlMs / 2 ** 32), true);
      view.setUint32(12, (entry.tags ?? []).length, true);
      view.setUint32(16, tags.length, true);
      element.set(key, 20);
      element.set(tags, 20 + key.length);
      return element;
    });
    const request = encodeList(elements);
    const requestPtr = this.scratch(request);
    const out = this.alloc(4 + entries.length * 4);
    const lenPtr = this.alloc(4);
    const code = this.wasm.__blaze_cache_set_many_meta(
      this.id, requestPtr, request.length, out, 4 + entries.length * 4, lenPtr,
    );
    if (code < 0) throwFlat(code, 'setManyMeta');
    const count = this.data.get().getUint32(out, true);
    const ids = new DataView(this.wasm.memory.buffer, out + 4, count * 4);
    return Array.from({ length: count }, (_, i) => ids.getUint32(i * 4, true));
  }

  /** Hit/SIEVE-touching lookup by stable id. */
  getById(id: number): boolean {
    this.tick();
    const code = this.wasm.__blaze_cache_get_by_id(this.id, id);
    if (code === OK) return true;
    if (code === MISS) return false;
    throwFlat(code, 'getById');
  }

  /** Observation-only presence by id (no stats, no SIEVE). */
  peekById(id: number): boolean {
    this.tick();
    const code = this.wasm.__blaze_cache_peek_by_id(this.id, id);
    if (code === OK) return true;
    if (code === MISS) return false;
    throwFlat(code, 'peekById');
  }

  /** Existence by id (no stats, no SIEVE). */
  hasById(id: number): boolean {
    this.tick();
    const code = this.wasm.__blaze_cache_has_by_id(this.id, id);
    if (code === OK) return true;
    if (code === MISS) return false;
    throwFlat(code, 'hasById');
  }

  /** Count a miss the host resolved locally, without a wasm lookup. */
  recordMiss(): void {
    const code = this.wasm.__blaze_cache_record_miss(this.id);
    if (code < 0) throwFlat(code, 'recordMiss');
  }

  // ── metadata / tags / enumeration ───────────────────────────────────────────

  /** Metadata for one key, or `undefined` when absent/expired. No stats, no SIEVE. */
  entryMeta(key: KeyInput): EntryMeta | undefined {
    this.tick();
    const kb = encodeKey(key);
    const result = this.readRecord('entryMeta', (out, cap, lenPtr) => {
      const keyPtr = this.scratch(kb);
      return this.wasm.__blaze_cache_entry_meta(this.id, keyPtr, kb.length, out, cap, lenPtr);
    });
    return result === null ? undefined : this.decodeMeta(result.ptr, result.len).meta;
  }

  /** Metadata for every live entry. */
  entriesMeta(): EntryMeta[] {
    this.tick();
    const result = this.readRecord('entriesMeta', (out, cap, lenPtr) =>
      this.wasm.__blaze_cache_entries_meta(this.id, out, cap, lenPtr),
    )!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map(
      (element) => this.decodeMeta(element.ptr, element.len).meta,
    );
  }

  /** Full entry for one key, or `undefined` when absent/expired. */
  entry(key: KeyInput): Entry | undefined {
    this.tick();
    const kb = encodeKey(key);
    const result = this.readRecord('entry', (out, cap, lenPtr) => {
      const keyPtr = this.scratch(kb);
      return this.wasm.__blaze_cache_entry(this.id, keyPtr, kb.length, out, cap, lenPtr);
    });
    return result === null ? undefined : this.decodeEntry(result.ptr, result.len);
  }

  /** Every live entry. */
  entries(): Entry[] {
    this.tick();
    const result = this.readRecord('entries', (out, cap, lenPtr) =>
      this.wasm.__blaze_cache_entries(this.id, out, cap, lenPtr),
    )!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map((element) =>
      this.decodeEntry(element.ptr, element.len),
    );
  }

  /** Tags attached to `key` (empty when the key is unknown). */
  tagsOf(key: KeyInput): string[] {
    this.tick();
    const kb = encodeKey(key);
    const result = this.readRecord('tagsOf', (out, cap, lenPtr) => {
      const keyPtr = this.scratch(kb);
      return this.wasm.__blaze_cache_tags_of(this.id, keyPtr, kb.length, out, cap, lenPtr);
    })!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map((element) =>
      utf8Decode.decode(this.bytesAt(element)),
    );
  }

  /** Whether `key` carries `tag`. */
  hasTag(key: KeyInput, tag: string): boolean {
    this.tick();
    const kb = encodeKey(key);
    const tagBytes = new TextEncoder().encode(tag);
    const keyPtr = this.scratch(kb);
    const tagPtr = this.scratch(tagBytes);
    const code = this.wasm.__blaze_cache_has_tag(
      this.id, keyPtr, kb.length, tagPtr, tagBytes.length,
    );
    if (code === OK) return true;
    if (code === MISS) return false;
    throwFlat(code, 'hasTag');
  }

  /** Every live key, decoded as UTF-8 (the monorepo's string key space). */
  keys(): string[] {
    this.tick();
    const result = this.readRecord('keys', (out, cap, lenPtr) =>
      this.wasm.__blaze_cache_keys(this.id, out, cap, lenPtr),
    )!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map((element) =>
      decodeKey(this.bytesAt(element)),
    );
  }

  /** Every live key carrying `tag`. */
  keysWithTag(tag: string): string[] {
    this.tick();
    const tagBytes = new TextEncoder().encode(tag);
    const result = this.readRecord('keysWithTag', (out, cap, lenPtr) => {
      const tagPtr = this.scratch(tagBytes);
      return this.wasm.__blaze_cache_keys_with_tag(
        this.id, tagPtr, tagBytes.length, out, cap, lenPtr,
      );
    })!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map((element) =>
      decodeKey(this.bytesAt(element)),
    );
  }

  /** Remove every entry carrying any of `tags`; returns the removed keys. */
  invalidateTags(...tags: string[]): string[] {
    this.tick();
    this.materializeViews(); // removals bump the generation
    const tagsBuf = encodeTags(tags);
    const result = this.readRecord('invalidateTags', (out, cap, lenPtr) => {
      const tagsPtr = tagsBuf !== null ? this.scratch(tagsBuf) : 0;
      return this.wasm.__blaze_cache_invalidate_tags(
        this.id, tagsPtr, tagsBuf?.length ?? 0, out, cap, lenPtr,
      );
    })!;
    const removed: string[] = [];
    for (const element of decodeList(this.wasm.memory, result.ptr, result.len)) {
      const raw = this.bytesAt(element);
      const idKey = keyId(raw);
      const stored = this.kinds.get(idKey);
      if (stored?.kind === 'ref') this.refs.release(stored.handle);
      this.kinds.delete(idKey);
      removed.push(decodeKey(raw));
    }
    return removed;
  }

  /** Detached copy of a Bytes value (survives eviction, reuse and `memory.grow`). */
  getBytesCopy(key: KeyInput): Uint8Array | undefined {
    return this.getBytes(key)?.slice();
  }

  // ── drop log, stats and lifecycle ───────────────────────────────────────────

  /** Toggle the engine's drop log (off by default; disabling clears pending drops). */
  setDropTracking(enabled: boolean): void {
    const code = this.wasm.__blaze_cache_set_drop_tracking(this.id, enabled ? 1 : 0);
    if (code < 0) throwFlat(code, 'setDropTracking');
  }

  /** Engine-initiated drops since the last call (evictions and expirations). */
  drainDrops(): DropEvent[] {
    this.tick();
    const result = this.readRecord('drainDrops', (out, cap, lenPtr) =>
      this.wasm.__blaze_cache_drain_drops(this.id, out, cap, lenPtr),
    )!;
    return decodeList(this.wasm.memory, result.ptr, result.len).map((element) =>
      this.decodeDrop(element.ptr, element.len),
    );
  }

  /** Zero the cumulative counters (stored entries are untouched). */
  resetStats(): void {
    const code = this.wasm.__blaze_cache_reset_stats(this.id);
    if (code < 0) throwFlat(code, 'resetStats');
  }

  /** Live entry count. */
  size(): number {
    this.tick();
    const out = this.alloc(4);
    const code = this.wasm.__blaze_cache_size(this.id, out);
    if (code < 0) throwFlat(code, 'size');
    return this.data.get().getUint32(out, true);
  }

  /** Configured entry capacity. */
  capacity(): number {
    this.tick();
    const out = this.alloc(4);
    const code = this.wasm.__blaze_cache_capacity(this.id, out);
    if (code < 0) throwFlat(code, 'capacity');
    return this.data.get().getUint32(out, true);
  }

  /** Remove every entry. */
  clear(): void {
    this.materializeViews(); // clear bumps the generation
    const code = this.wasm.__blaze_cache_clear(this.id);
    if (code < 0) throwFlat(code, 'clear');
    this.refs.clear();
    this.kinds.clear();
  }

  /** Remove expired entries and return their keys. */
  prune(): string[] {
    this.tick();
    this.materializeViews(); // removals bump the generation
    const result = this.readRecord('prune', (out, cap, lenPtr) =>
      this.wasm.__blaze_cache_prune(this.id, out, cap, lenPtr),
    )!;
    const removed: string[] = [];
    for (const element of decodeList(this.wasm.memory, result.ptr, result.len)) {
      const raw = this.bytesAt(element);
      const idKey = keyId(raw);
      const stored = this.kinds.get(idKey);
      if (stored?.kind === 'ref') this.refs.release(stored.handle);
      this.kinds.delete(idKey);
      removed.push(decodeKey(raw));
    }
    return removed;
  }

  // ── indexes / query ─────────────────────────────────────────────────────────

  /** Turn on the query indexes (query without them throws IndexesDisabled). */
  enableIndexes(): void {
    const code = this.wasm.__blaze_cache_enable_indexes(this.id);
    if (code < 0) throwFlat(code, 'enableIndexes');
  }

  /** One bounded metadata query page (requires {@link enableIndexes}). */
  queryKeys(filter: QueryFilter): QueryKeysPage {
    this.tick();
    const record = encodeQueryFilter(filter);
    const result = this.readRecord('queryKeys', (out, cap, lenPtr) => {
      const filterPtr = this.scratch(record);
      return this.wasm.__blaze_cache_query_keys(
        this.id, filterPtr, record.length, out, cap, lenPtr,
      );
    })!;
    return this.decodeQueryPage(result.ptr, result.len);
  }

  /** Number of matches, ignoring paging (requires {@link enableIndexes}). */
  queryCount(filter: Omit<QueryFilter, 'limit'> = {}): number {
    this.tick();
    const record = encodeQueryFilter(filter);
    const filterPtr = this.scratch(record);
    const out = this.alloc(4);
    const code = this.wasm.__blaze_cache_query_count(this.id, filterPtr, record.length, out);
    if (code < 0) throwFlat(code, 'queryCount');
    return this.data.get().getUint32(out, true);
  }

  /** Decode a Query page record (ADR-0008 C). */
  private decodeQueryPage(ptr: number, len: number): QueryKeysPage {
    if (len < 24) throw new LoomError('BadArg', 'malformed query page');
    const view = new DataView(this.wasm.memory.buffer, ptr, len);
    if (view.getUint32(0, true) !== 1) throw new LoomError('BadArg', 'unknown query page version');
    const rowCount = view.getUint32(4, true);
    const totalPresent = view.getUint32(8, true) === 1;
    const total = view.getUint32(12, true);
    const cursorLen = view.getUint32(16, true);
    const rowsLen = view.getUint32(20, true);
    if (24 + rowsLen + cursorLen !== len) {
      throw new LoomError('BadArg', 'malformed query page: lengths');
    }
    const rows = decodeList(this.wasm.memory, ptr + 24, rowsLen).map((row) =>
      this.decodeQueryRow(row.ptr, row.len),
    );
    if (rows.length !== rowCount) {
      throw new LoomError('BadArg', 'malformed query page: row count');
    }
    const cursor =
      cursorLen === 0
        ? null
        : utf8Decode.decode(new Uint8Array(this.wasm.memory.buffer, ptr + 24 + rowsLen, cursorLen));
    return { rows, nextCursor: cursor, ...(totalPresent ? { total } : {}) };
  }

  /** Decode a QueryRow record. */
  private decodeQueryRow(ptr: number, len: number): QueryRow {
    const view = new DataView(this.wasm.memory.buffer, ptr, len);
    let at = 0;
    if (len < 4) throw new LoomError('BadArg', 'malformed query row');
    const keyLen = view.getUint32(at, true);
    at += 4;
    if (at + keyLen > len) throw new LoomError('BadArg', 'malformed query row: key');
    const key = decodeKey(new Uint8Array(this.wasm.memory.buffer, ptr + at, keyLen));
    at += keyLen;
    if (at + 12 > len) throw new LoomError('BadArg', 'malformed query row: ttl');
    const ttlPresent = view.getUint32(at, true);
    at += 4;
    const ttlMs = ttlPresent === 1 ? view.getFloat64(at, true) : null;
    at += 8;
    const tagCount = view.getUint32(at, true);
    at += 4;
    const tags: string[] = [];
    for (let i = 0; i < tagCount; i += 1) {
      if (at + 4 > len) throw new LoomError('BadArg', 'malformed query row: tag');
      const tagLen = view.getUint32(at, true);
      at += 4;
      if (at + tagLen > len) throw new LoomError('BadArg', 'malformed query row: tag');
      tags.push(utf8Decode.decode(new Uint8Array(this.wasm.memory.buffer, ptr + at, tagLen)));
      at += tagLen;
    }
    if (at !== len) throw new LoomError('BadArg', 'malformed query row: trailing bytes');
    return { key, ttlMs, tags };
  }

  /** Decode a Drop record (ADR-0008 B). */
  private decodeDrop(ptr: number, len: number): DropEvent {
    if (len < 20) throw new LoomError('BadArg', 'malformed drop record');
    const view = new DataView(this.wasm.memory.buffer, ptr, len);
    const id = view.getUint32(0, true);
    const reason = view.getUint32(4, true) === 0 ? 'evict' : 'expire';
    const kind = view.getUint32(8, true);
    const keyLen = view.getUint32(12, true);
    const valueLen = view.getUint32(16, true);
    let at = 20;
    if (at + keyLen + (kind === KINDS.Bytes ? valueLen : 4) > len) {
      throw new LoomError('BadArg', 'malformed drop record: lengths');
    }
    const key = decodeKey(new Uint8Array(this.wasm.memory.buffer, ptr + at, keyLen));
    at += keyLen;
    const value =
      kind === KINDS.Bytes
        ? new Uint8Array(this.wasm.memory.buffer, ptr + at, valueLen).slice()
        : this.refs.tryGet(view.getUint32(at, true));
    return { id, reason, key, value };
  }

  async get<T>(key: KeyInput, options: GetOptions = {}): Promise<T | undefined> {
    const { signal, loader } = options;
    throwIfAborted(signal);
    const hit = this.getSync<T>(key);
    if (hit !== undefined) return hit;
    if (loader === undefined) return undefined;

    const k = typeof key === 'string' ? key : decodeKey(key);
    const loaded = await loader(k, signal);
    throwIfAborted(signal); // every await boundary re-checks (D4)
    if (loaded === undefined) return undefined;
    if (loaded instanceof Uint8Array) {
      throw new LoomError('BadArg', 'loader must return an object for get(); use getBytes() for bytes');
    }
    this.set(key, loaded);
    return loaded as T;
  }

  set(key: KeyInput, value: ValueInput, options: SetOptions = {}): void {
    const { ttlMs = 0, tags = [] } = options;
    if (!Number.isInteger(ttlMs) || ttlMs < 0) {
      throw new LoomError('BadArg', 'ttlMs must be a non-negative integer');
    }
    if (ttlMs > 0) this.ttlSeen = true;
    if (value === undefined) {
      // `undefined` is reserved for MISS — storing it would make reads ambiguous.
      throw new LoomError('BadArg', 'cannot store undefined; use null');
    }
    this.tick();
    this.materializeViews(); // the raw path can mutate without allocating
    const kb = encodeKey(key);
    const idKey = keyId(kb);
    const previous = this.kinds.get(idKey); // released only after a successful overwrite

    let code: number;
    let stored: Stored;
    if (value instanceof Uint8Array) {
      stored = { kind: 'bytes' };
      // Bytes always live in the arena: the raw path only moves the *key* out of it.
      const valuePtr = this.scratch(value);
      code = this.writeEntry(kb, KINDS.Bytes, valuePtr, value.length, ttlMs, tags);
    } else {
      const handle = this.refs.alloc(value);
      stored = { kind: 'ref', handle };
      code = this.writeEntry(kb, KINDS.Ref, handle, 0, ttlMs, tags);
      if (code < 0) this.refs.release(handle); // the engine stored nothing — reclaim
    }
    if (code < 0) throwFlat(code, 'set');
    // Overwrite succeeded: the engine dropped the old value, so its handle (if any)
    // is no longer reachable through wasm — reclaim it before adopting the new one.
    if (previous?.kind === 'ref') this.refs.release(previous.handle);
    this.kinds.set(idKey, stored);
  }

  /**
   * One write export: the raw setters with the key (and tags) in persistent scratch when
   * available, else the arena form with the flat tag record. All arena inputs must already
   * be allocated by the caller (the epoch rule).
   */
  private writeEntry(
    kb: Uint8Array,
    kind: number,
    valueRefOrPtr: number,
    valueLen: number,
    ttlMs: number,
    tags: string[],
  ): number {
    const ttl = BigInt(ttlMs);
    if (this.keyScratch.enabled && this.tagScratch.enabled) {
      const key = this.keyScratch.encode(kb);
      if (tags.length === 0) {
        return this.wasm.__blaze_cache_set_raw(
          this.id, key.ptr, key.len, kind, valueRefOrPtr, valueLen, ttl,
        );
      }
      const flatTags = this.tagScratch.encode(tags);
      if (tags.length === 1) {
        return this.wasm.__blaze_cache_set_raw_one_tag(
          this.id, key.ptr, key.len, kind, valueRefOrPtr, valueLen, ttl,
          flatTags.ptr, flatTags.len,
        );
      }
      return this.wasm.__blaze_cache_set_raw_tags(
        this.id, key.ptr, key.len, kind, valueRefOrPtr, valueLen, ttl,
        flatTags.ptr, flatTags.len,
      );
    }

    // Arena path: flat tag record + key, then the single 0.2.0 write export.
    const tagsBuf = encodeTags(tags);
    const tagsPtr = tagsBuf !== null ? this.scratch(tagsBuf) : 0;
    const tagsLen = tagsBuf !== null ? tagsBuf.length : 0;
    const keyPtr = this.scratch(kb);
    return this.wasm.__blaze_cache_set(
      this.id, keyPtr, kb.length, kind, valueRefOrPtr, valueLen, ttl, tagsPtr, tagsLen,
    );
  }

  has(key: KeyInput): boolean {
    this.tick();
    const { kb, idKey } = keyBytes(key);
    const code = this.keyScratch.enabled
      ? (() => {
          const scratch = this.keyScratch.encode(kb);
          return this.wasm.__blaze_cache_has_raw(this.id, scratch.ptr, scratch.len);
        })()
      : (() => {
          const keyPtr = this.scratch(kb);
          return this.wasm.__blaze_cache_has(this.id, keyPtr, kb.length);
        })();
    if (code === OK) return true;
    if (code === MISS) {
      this.forget(idKey); // expired or evicted — reclaim the runtime's record
      return false;
    }
    throwFlat(code, 'has');
  }

  delete(key: KeyInput): boolean {
    this.tick();
    this.materializeViews(); // the raw path can mutate without allocating
    const { kb, idKey } = keyBytes(key);
    const code = this.keyScratch.enabled
      ? (() => {
          const scratch = this.keyScratch.encode(kb);
          return this.wasm.__blaze_cache_delete_raw(this.id, scratch.ptr, scratch.len);
        })()
      : (() => {
          const keyPtr = this.scratch(kb);
          return this.wasm.__blaze_cache_delete(this.id, keyPtr, kb.length);
        })();
    if (code === OK) {
      const stored = this.kinds.get(idKey);
      if (stored?.kind === 'ref') this.refs.release(stored.handle);
      this.kinds.delete(idKey);
      return true;
    }
    if (code === MISS) {
      this.forget(idKey); // already gone (expired/evicted) — reclaim the record
      return false;
    }
    throwFlat(code, 'delete');
  }

  stats(): Stats {
    this.tick();
    const buf = this.alloc(56);
    const code = this.wasm.__blaze_cache_stats(this.id, buf, 56);
    if (code < 0) throwFlat(code, 'stats');
    const view = this.data.get();
    const out = {} as Stats;
    STATS_FIELDS.forEach((field: StatsField, i) => {
      out[field] = view.getBigUint64(buf + i * 8, true);
    });
    return out;
  }

  close(): void {
    this.materializeViews(); // close bumps the generation
    const code = this.wasm.__blaze_cache_close(this.id);
    if (code < 0) throwFlat(code, 'close'); // double close → Closed
    this.refs.clear();
    this.kinds.clear();
    this.live.clear();
  }
}

/** Compile-time conformance: the class satisfies the generated API, static side too. */
export const _apiCheck: BlazeCacheClass = BlazeCache;

/**
 * Convenience factory (ADR-0005): `createBlazeCache({ source, capacity })`.
 * `wasmUrl` is accepted as an alias for `source` (the roadmap's greenfield example).
 * The option type is the generated contract — implementation and `api.d.ts` cannot drift.
 */
export async function createBlazeCache(options: CreateBlazeCacheOptions): Promise<BlazeCacheApi> {
  const source = options.source ?? options.wasmUrl;
  if (source === undefined) {
    throw new LoomError('BadArg', 'createBlazeCache requires `source` (or `wasmUrl`)');
  }
  const opts: BlazeCacheOptions = {};
  if (options.capacity !== undefined) opts.capacity = options.capacity;
  if (options.expectedAbi !== undefined) opts.expectedAbi = options.expectedAbi;
  return BlazeCache.open(source, opts);
}

/** Compile-time conformance: the factory's signature matches the generated declaration. */
export const _factoryCheck: (options: CreateBlazeCacheOptions) => Promise<BlazeCacheApi> =
  createBlazeCache;
