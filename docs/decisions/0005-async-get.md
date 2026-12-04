# ADR-0005: Async `get` and the JS runtime contract (D4)

**Status:** accepted for 0.3.0
**Date:** 2026-12-04
**Deciders:** blaze-cache maintainers
**Relates to:** [v0.3.0 plan](../plan/0.3.0.md), [ADR-0001](0001-abi-strategy.md) (flat ABI, view rule),
[ADR-0003](0003-value-representation.md) (Ref handles), [`blaze-v2.loom`](blaze-v2.loom) (the contract)

## Context

`blaze-v2.loom` declares `fn get(borrow self, key: Key) async Option<Value> effects [cancel]`
alongside the sync subset. The roadmap's D4 asks how that `async`/`effects [cancel]` lowers:

1. **Async in wasm** — asyncify or an explicit promise/poll ABI inside the module. The schema's
   `async` and `effects [cancel]` become wasm concerns.
2. **TS orchestration** — wasm stays sync-only (`get_sync` already exists and is the hot path);
   the async shape, cancellation and any loader work live in the TypeScript runtime, where
   `AbortSignal` already exists.

0.2.0 shipped only the sync exports, so `get` currently has no implementation at all — the
decision is not "which wasm export" but "where does the declared async behaviour live". This
ADR also fixes the runtime contract the 0.3.0 generator, example and types must all agree on,
so M3 does not invent it ad hoc.

## Decision

**Option (b): async `get` lowers entirely to the TypeScript runtime; wasm stays sync-only.**

* No async wasm export, no asyncify, no promise ABI. `get_sync` remains the only read path in
  wasm; `__blaze_tick` keeps the host-driven clock (ADR-0002). The schema's `async`/`effects
  [cancel]` annotations are marked **TS-side** — as `blaze-v2.loom` already anticipates.
* Cancellation is an `AbortSignal` in JS, checked before the sync call and around any awaited
  loader. An aborted operation raises `LoomError('Aborted')`. Wasm never learns about signals.

### Runtime contract pinned by this ADR (M3 implements exactly this)

**Public surface** (`BlazeCache` class, plus a `createBlazeCache(options)` convenience factory).
Types are generated into `generated/api.d.ts` from `blaze-v2.loom` (the schema is the contract):

```ts
type KeyInput = string | Uint8Array;
type ValueInput = unknown;               // object → Ref (kind 0); Uint8Array → Bytes (kind 1)
type WasmSource = BufferSource | URL | string | WebAssembly.Module;
interface SetOptions { ttlMs?: number; tags?: string[] }
interface GetOptions { signal?: AbortSignal; loader?: Loader }
interface BlazeCacheOptions { capacity?: number; expectedAbi?: number }
type Loader = (key: string, signal?: AbortSignal) => Promise<ValueInput | undefined>;

class BlazeBytesView {                    // a `view<buffer>` over Bytes results
  get byteLength(): number;
  get bytes(): Uint8Array;                // rebuilt on memory.grow; throws StaleView
  slice(): Uint8Array;                    // detached copy, never stale
}

class BlazeCache {
  static open(source: WasmSource, options?: BlazeCacheOptions): Promise<BlazeCache>;
  getSync<T>(key: KeyInput): T | undefined;          // Ref keys; BadArg on a Bytes key
  getBytes(key: KeyInput): BlazeBytesView | undefined; // Bytes keys; BadArg on a Ref key
  get<T>(key: KeyInput, options?: GetOptions): Promise<T | undefined>;
  set(key: KeyInput, value: ValueInput, options?: SetOptions): void;
  has(key: KeyInput): boolean;
  delete(key: KeyInput): boolean;
  stats(): Stats;                                  // the 7-field loom-abi-v2 struct
  close(): void;
}
```

* **Kind split.** `get_sync` returns an ambiguous payload (a `Ref` handle is 4 bytes; so is a
  4-byte `Bytes` value), so the runtime tracks the kind it stored per key and splits the API:
  `get`/`getSync` are the `Ref` path, `getBytes` is the `Bytes` path. A kind mismatch throws
  `LoomError('BadArg')` with an actionable message — never a misdecoded value.
* `get()` orchestration: check `signal` → `getSync` → on miss, if a `loader` was provided,
  await it (abort-aware), `set` the result, and return it; no loader means a fast miss,
  identical to `getSync`. Every `await` boundary re-checks the signal. A loader must return an
  object (`Uint8Array` → `BadArg`; use `getBytes` for bytes).
* **Error surface.** Every non-`MISS` flat failure throws a typed `LoomError` —
  `AbiMismatch | BadArg | StaleView | Closed | Oom | Aborted | DanglingRef`. A silent
  `undefined` on an ABI error is forbidden (roadmap invariant); `undefined` from
  `get`/`getSync` means exactly `Option::None` — key absent or expired.
* **Handle lifetime (completes ADR-0003).** The runtime owns a monotonic `u32` allocator and a
  `Map<u32, unknown>`. Objects are registered with a `FinalizationRegistry` so a GC'd object
  reclaims its handle; a later `get` through that reclaimed handle raises `LoomError('DanglingRef')`,
  never a fabricated value. `close()` clears the map and the registry registrations
  deterministically — tests assert this path, never GC timing.
* **View discipline (ADR-0001, enforced at runtime).** Every bytes result is decoded at use
  time from the *current* `memory.buffer` and validated against `__blaze_generation` plus
  buffer identity; a mismatch raises `LoomError('StaleView')` instead of reading detached
  memory.

## Consequences

* One read path in wasm (`get_sync`) keeps the module sync-only, panic-free and small — the M3
  spike's ~0.22 µs hot path is untouched by async concerns.
* Cancellation semantics are exactly as rich as JS (`AbortSignal`), not a wasm approximation,
  and cost nothing when unused.
* The schema's `async`/`effects` annotations describe the **host contract**, not wasm exports;
  ADR-0001's v2 section and `blaze-v2.loom` already say so — this ADR makes it binding for
  0.3.0.
* The pinned surface above is what `generated/index.d.ts`, the example and the tests all code
  against; changing it after M3 is a schema-visible decision, not a refactor.
