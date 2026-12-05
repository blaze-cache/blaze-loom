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
  GetOptions,
  KeyInput,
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

/**
 * What the runtime recorded for a key's value (ADR-0005's kind split) — for `ref`
 * entries the owning handle too, so it can be released when the engine stops
 * holding it (delete, overwrite, expiry/eviction discovered as a miss).
 */
type Stored =
  | { kind: 'ref'; handle: number }
  | { kind: 'bytes' };

/** Allocate `len` arena bytes after materializing every live view (see `view.ts`). */
function allocRaw(wasm: FlatExports, live: Set<BlazeBytesView>, len: number): number {
  if (live.size > 0) {
    for (const view of live) view.materialize();
    live.clear();
  }
  const ptr = wasm.__blaze_arena_alloc(len);
  if (ptr === 0) throw new LoomError('Oom', `arena allocation of ${len} bytes failed`);
  return ptr;
}

export class BlazeCache implements BlazeCacheApi {
  private readonly wasm: FlatExports;
  private readonly id: number;
  private readonly live: Set<BlazeBytesView>;
  private readonly refs = new RefStore();
  private readonly kinds = new Map<string, Stored>();

  private constructor(wasm: FlatExports, id: number, live: Set<BlazeBytesView>) {
    this.wasm = wasm;
    this.id = id;
    this.live = live;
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

  /** Copy `bytes` into the arena; all scratch for one op is allocated before its export. */
  private scratch(bytes: Uint8Array): number {
    const ptr = this.alloc(bytes.length);
    if (bytes.length > 0) {
      new Uint8Array(this.wasm.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return ptr;
  }

  /** Drive the host clock (ADR-0002) before any call that can expire entries. */
  private tick(): void {
    this.wasm.__blaze_tick(now());
  }

  // ── reads (shared by getSync / getBytes) ────────────────────────────────────

  /**
   * A read discovered the engine no longer holds the key (TTL expiry or capacity
   * eviction): reclaim the runtime's record so its `Ref` handle is not leaked.
   */
  private forget(kb: Uint8Array): void {
    const stored = this.kinds.get(keyId(kb));
    if (stored === undefined) return;
    if (stored.kind === 'ref') this.refs.release(stored.handle);
    this.kinds.delete(keyId(kb));
  }

  /**
   * Probe then read, in two epochs (the probe sizes the out buffer). Returns the raw
   * discrimination the kind split needs: a miss, a `Ref` handle, or a live bytes view.
   */
  private readRaw(kb: Uint8Array): 'miss' | { handle: number } | { view: BlazeBytesView } {
    // Epoch 1: probe for the value length.
    const keyPtr = this.scratch(kb);
    const lenPtr = this.alloc(4);
    let code = this.wasm.__blaze_cache_get_sync(this.id, keyPtr, kb.length, 0, 0, lenPtr);
    if (code === MISS) {
      this.forget(kb);
      return 'miss';
    }
    if (code < 0) throwFlat(code, 'get');
    const len = new DataView(this.wasm.memory.buffer).getUint32(lenPtr, true);

    // Epoch 2: the first alloc recycles epoch 1 — `len` was already read.
    const keyPtr2 = this.scratch(kb);
    const out = this.alloc(len);
    const lenPtr2 = this.alloc(4);
    code = this.wasm.__blaze_cache_get_sync(this.id, keyPtr2, kb.length, out, len, lenPtr2);
    if (code === MISS) {
      this.forget(kb); // expired between the two probes
      return 'miss';
    }
    if (code < 0) throwFlat(code, 'get');

    const stored = this.kinds.get(keyId(kb));
    if (stored === undefined) {
      // Impossible through this class: `set` is the only writer and it records the entry.
      throw new LoomError('BadArg', 'stored value kind is unknown to the runtime');
    }
    if (stored.kind === 'ref') {
      const handle = new DataView(this.wasm.memory.buffer).getUint32(out, true);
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

  // ── public API (schema `resource Cache`, lowered per ADR-0005) ──────────────

  getSync<T>(key: KeyInput): T | undefined {
    this.tick();
    const result = this.readRaw(encodeKey(key));
    if (result === 'miss') return undefined;
    if ('handle' in result) return this.refs.get(result.handle) as T;
    throw new LoomError('BadArg', 'key holds Bytes — call getBytes() instead of getSync()');
  }

  getBytes(key: KeyInput): BlazeBytesView | undefined {
    this.tick();
    const result = this.readRaw(encodeKey(key));
    if (result === 'miss') return undefined;
    if ('view' in result) return result.view;
    throw new LoomError('BadArg', 'key holds a Ref (object) — call get()/getSync() instead of getBytes()');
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
    if (value === undefined) {
      // `undefined` is reserved for MISS — storing it would make reads ambiguous.
      throw new LoomError('BadArg', 'cannot store undefined; use null');
    }
    this.tick();
    const kb = encodeKey(key);

    // Tags: flat `[u32 byte_len][UTF-8 bytes]…` records (schema `alias Tags`).
    let tagsBuf: Uint8Array | null = null;
    if (tags.length > 0) {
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
      tagsBuf = new Uint8Array(total);
      let off = 0;
      for (const part of parts) {
        tagsBuf.set(part, off);
        off += part.length;
      }
    }

    // One epoch: tags, key, value allocated first — then exactly one export.
    const tagsPtr = tagsBuf !== null ? this.scratch(tagsBuf) : 0;
    const tagsLen = tagsBuf !== null ? tagsBuf.length : 0;
    const keyPtr = this.scratch(kb);
    const idKey = keyId(kb);
    const previous = this.kinds.get(idKey); // released only after a successful overwrite

    let code: number;
    let stored: Stored;
    if (value instanceof Uint8Array) {
      stored = { kind: 'bytes' };
      const valuePtr = this.scratch(value);
      code = this.wasm.__blaze_cache_set(
        this.id, keyPtr, kb.length, KINDS.Bytes, valuePtr, value.length,
        BigInt(ttlMs), tagsPtr, tagsLen,
      );
    } else {
      const handle = this.refs.alloc(value);
      stored = { kind: 'ref', handle };
      code = this.wasm.__blaze_cache_set(
        this.id, keyPtr, kb.length, KINDS.Ref, handle, 0,
        BigInt(ttlMs), tagsPtr, tagsLen,
      );
      if (code < 0) this.refs.release(handle); // the engine stored nothing — reclaim
    }
    if (code < 0) throwFlat(code, 'set');
    // Overwrite succeeded: the engine dropped the old value, so its handle (if any)
    // is no longer reachable through wasm — reclaim it before adopting the new one.
    if (previous?.kind === 'ref') this.refs.release(previous.handle);
    this.kinds.set(idKey, stored);
  }

  has(key: KeyInput): boolean {
    this.tick();
    const kb = encodeKey(key);
    const keyPtr = this.scratch(kb);
    const code = this.wasm.__blaze_cache_has(this.id, keyPtr, kb.length);
    if (code === OK) return true;
    if (code === MISS) {
      this.forget(kb); // expired or evicted — reclaim the runtime's record
      return false;
    }
    throwFlat(code, 'has');
  }

  delete(key: KeyInput): boolean {
    this.tick();
    const kb = encodeKey(key);
    const keyPtr = this.scratch(kb);
    const code = this.wasm.__blaze_cache_delete(this.id, keyPtr, kb.length);
    if (code === OK) {
      const idKey = keyId(kb);
      const stored = this.kinds.get(idKey);
      if (stored?.kind === 'ref') this.refs.release(stored.handle);
      this.kinds.delete(idKey);
      return true;
    }
    if (code === MISS) {
      this.forget(kb); // already gone (expired/evicted) — reclaim the record
      return false;
    }
    throwFlat(code, 'delete');
  }

  stats(): Stats {
    this.tick();
    const buf = this.alloc(56);
    const code = this.wasm.__blaze_cache_stats(this.id, buf, 56);
    if (code < 0) throwFlat(code, 'stats');
    const view = new DataView(this.wasm.memory.buffer);
    const out = {} as Stats;
    STATS_FIELDS.forEach((field: StatsField, i) => {
      out[field] = view.getBigUint64(buf + i * 8, true);
    });
    return out;
  }

  close(): void {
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
