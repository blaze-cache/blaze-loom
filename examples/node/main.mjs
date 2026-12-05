/**
 * Plain-Node greenfield example — no bundler, no plugin, no wasm-bindgen.
 *
 * Covers the Phase 2 exit criteria against the *packed* tarball:
 *   1. object round-trip **by reference** and bytes round-trip as a **live view**;
 *   2. surviving a **forced `memory.grow`** (the view rebuilds on the new buffer).
 *
 * Run it with `./run.sh` — that packs the repo and installs the tarball exactly
 * the way a consumer would `npm install @blaze-cache/wasm`.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { BlazeCache, createBlazeCache, instantiate } from '@blaze-cache/wasm';

// The engine ships inside the package — resolve it through the `exports` subpath.
const require = createRequire(import.meta.url);
const wasmPath = require.resolve('@blaze-cache/wasm/blaze_cache_wasm.wasm');
const bytes = await readFile(wasmPath);

// ── 1. The public factory (the roadmap's greenfield entry point) ─────────────
const cache = await createBlazeCache({ source: bytes });

// Objects round-trip by reference — a `Ref` handle, never a structured clone.
const user = { id: 42, name: 'Ada' };
cache.set('user:42', user, { ttlMs: 60_000 });
assert.equal(await cache.get('user:42'), user, 'async get() returns the same reference');
assert.equal(cache.getSync('user:42'), user, 'getSync() returns the same reference');

// Bytes round-trip as a live view over the arena (read at use time).
const blob = new Uint8Array([1, 2, 3, 4]);
cache.set('blob:1', blob);
assert.deepEqual([...cache.getBytes('blob:1').bytes], [1, 2, 3, 4]);

// A miss is `undefined` (the schema's Option<Value>), not an exception.
assert.equal(cache.getSync('nope'), undefined);
cache.close();

// ── 2. Forced memory.grow: a view survives a linear-memory grow ──────────────
// `instantiate` exposes the module so the example can grow it the way the runtime
// tests do. No mutation happens between taking the view and growing, so the view
// must re-read its bytes from the fresh `memory.buffer` instead of raising
// StaleView (linear memory never moves bytes — only the buffer object swaps).
const { wasm } = await instantiate(bytes);
const grown = BlazeCache.fromWasm(wasm);
grown.set('bin', new Uint8Array([7, 7, 7, 7]));
const view = grown.getBytes('bin');
assert.notEqual(wasm.memory.grow(1), -1, 'grow must succeed on this module');
assert.deepEqual([...view.bytes], [7, 7, 7, 7], 'data intact after grow');
assert.equal(view.bytes.buffer, wasm.memory.buffer, 'view rebuilt on the new buffer');
grown.close();

console.log('example-node: PASS (object ref, bytes view, forced memory.grow)');
