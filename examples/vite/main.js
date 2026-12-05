/**
 * Browser greenfield example — the roadmap's Phase 2 snippet:
 * `createBlazeCache({ wasmUrl })`.
 *
 * Vite resolves the package's `exports` subpath and serves the `.wasm` as an
 * asset (`?url` returns its URL); `instantiate` fetches it in the browser. No
 * wasm-bindgen, no bundler plugin.
 */
import wasmUrl from '@blaze-cache/wasm/blaze_cache_wasm.wasm?url';
import { createBlazeCache } from '@blaze-cache/wasm';

const out = document.querySelector('#out');
const lines = [];

const cache = await createBlazeCache({ wasmUrl });
lines.push(`engine loaded from ${wasmUrl}`);

// Objects round-trip by reference — a `Ref` handle, never a structured clone.
const user = { id: 42, name: 'Ada' };
cache.set('user:42', user, { ttlMs: 60_000 });
lines.push(`object by reference: ${(await cache.get('user:42')) === user}`);

// Bytes round-trip as a live Uint8Array view over the arena.
cache.set('blob:1', new Uint8Array([1, 2, 3, 4]));
lines.push(`bytes view: ${[...cache.getBytes('blob:1').bytes].join(', ')}`);

// Stats carry `bigint` fields — JSON.stringify needs a replacer for them.
lines.push(`stats: ${JSON.stringify(cache.stats(), (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);

cache.close();
out.textContent = lines.join('\n');
