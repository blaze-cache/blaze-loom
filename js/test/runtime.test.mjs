/**
 * Runtime tests (0.3.0 M3) — the exit criteria from docs/plan/0.3.0.md:
 * ABI mismatch, stale view, forced `memory.grow`, oversized key, close
 * semantics, Ref identity and abort must all be covered and green.
 *
 * Run: node --test 'js/test/glob' (Node 22.6+ strips the .ts types)
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BlazeCache } from '../runtime/cache.ts';
import { instantiate } from '../runtime/instantiate.ts';
import { LoomError } from '../runtime/errors.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM = resolve(root, 'target/wasm32-unknown-unknown/release/blaze_cache_wasm.wasm');
const bytes = await readFile(WASM);

/** Open a fresh cache on a fresh instance (each test gets its own). */
async function open(options) {
  return BlazeCache.open(bytes, options);
}

/** Assert `fn` throws a `LoomError` with the given code. */
function throwsLoom(fn, code, msg) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof LoomError, `expected LoomError, got ${err}`);
    assert.equal(err.code, code, msg ?? `expected code ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('ABI mismatch fails loudly before any call', async () => {
  await assert.rejects(
    () => BlazeCache.open(bytes, { expectedAbi: 999 }),
    (err) => {
      assert.ok(err instanceof LoomError);
      assert.equal(err.code, 'AbiMismatch');
      assert.match(err.message, /mismatch/i);
      return true;
    },
  );
  // And the default still opens fine.
  const cache = await open();
  cache.close();
});

test('Ref identity: objects round-trip by reference, never by copy', async () => {
  const cache = await open();
  const value = { nested: { list: [1, 2, 3] }, s: 'x' };
  cache.set('a', value);
  assert.equal(cache.getSync('a'), value, 'same object back, not a deserialised copy');

  // A second key holding a distinct object must not alias the first.
  const other = { nested: { list: [9] }, s: 'y' };
  cache.set('b', other);
  assert.equal(cache.getSync('a'), value);
  assert.equal(cache.getSync('b'), other);
  assert.notEqual(cache.getSync('a'), cache.getSync('b'));
  cache.close();
});

test('size/capacity/clear follow the engine', async () => {
  const cache = await open();
  assert.equal(cache.capacity(), 1024, 'default capacity');
  assert.equal(cache.size(), 0);
  cache.set('a', { v: 1 });
  cache.set('b', { v: 2 });
  assert.equal(cache.size(), 2);
  cache.clear();
  assert.equal(cache.size(), 0);
  assert.equal(cache.getSync('a'), undefined);
  cache.close();
});

test('close semantics: closed cache rejects every op with Closed', async () => {
  const cache = await open();
  cache.set('k', { v: 1 });
  cache.close();

  throwsLoom(() => cache.getSync('k'), 'Closed');
  throwsLoom(() => cache.getBytes('k'), 'Closed');
  throwsLoom(() => cache.set('k2', { v: 2 }), 'Closed');
  throwsLoom(() => cache.has('k'), 'Closed');
  throwsLoom(() => cache.delete('k'), 'Closed');
  throwsLoom(() => cache.stats(), 'Closed');
  throwsLoom(() => cache.close(), 'Closed'); // double close is Closed too
});

test('bytes round-trip through getBytes, with a kind split on mismatch', async () => {
  const cache = await open();
  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  cache.set('bin', payload);

  const view = cache.getBytes('bin');
  assert.ok(view, 'bytes key must resolve through getBytes');
  assert.equal(view.byteLength, 4);
  assert.deepEqual([...view.bytes], [...payload]);
  assert.deepEqual([...cache.getBytesCopy('bin')], [...payload], 'owned copy survives mutation');
  assert.equal(cache.getBytesCopy('missing'), undefined);

  // Kind split (ADR-0005): getSync on a Bytes key and getBytes on a Ref key both BadArg.
  throwsLoom(() => cache.getSync('bin'), 'BadArg', 'getSync on a Bytes key');
  cache.set('obj', { a: 1 });
  throwsLoom(() => cache.getBytes('obj'), 'BadArg', 'getBytes on a Ref key');
  cache.close();
});

test('stale view: any mutation raises StaleView instead of reading recycled memory', async () => {
  const cache = await open();
  cache.set('bin', new Uint8Array([1, 2, 3]));
  const view = cache.getBytes('bin');
  assert.deepEqual([...view.bytes], [1, 2, 3]);

  cache.set('other', { x: 1 }); // mutation bumps the generation
  throwsLoom(() => view.bytes, 'StaleView', 'live access after mutation');
  // slice() of a materialized snapshot still works (JS-owned copy).
  assert.deepEqual([...view.slice()], [1, 2, 3]);

  // A miss-then-expire path: delete also invalidates.
  cache.set('bin2', new Uint8Array([4, 5]));
  const view2 = cache.getBytes('bin2');
  assert.equal(cache.delete('bin2'), true);
  throwsLoom(() => view2.bytes, 'StaleView', 'live access after delete');
  cache.close();
});

test('forced memory.grow: the view rebuilds on the new buffer, data intact', async () => {
  const { wasm } = await instantiate(bytes);
  const cache = BlazeCache.fromWasm(wasm);
  cache.set('bin', new Uint8Array([7, 7, 7, 7]));
  const view = cache.getBytes('bin');
  const before = view.bytes;
  assert.deepEqual([...before], [7, 7, 7, 7]);

  const prevPages = wasm.memory.grow(1);
  assert.notEqual(prevPages, -1, 'grow must succeed on this module');

  // No mutation happened, so no StaleView — the view must re-read from the
  // fresh memory.buffer (linear memory grow never moves bytes).
  const after = view.bytes;
  assert.deepEqual([...after], [7, 7, 7, 7], 'data intact after grow');
  assert.equal(after.buffer, wasm.memory.buffer, 'view rebuilt on the new buffer');
  cache.close();
});

test('oversized key fails with Oom instead of growing unchecked', async () => {
  const cache = await open();
  // The arena is a fixed 1 MiB (src/arena.rs CAPACITY); a bigger allocation
  // must fail at the boundary, never trap or grow.
  const huge = new Uint8Array(2 * 1024 * 1024);
  throwsLoom(() => cache.set(huge, { v: 1 }), 'Oom', 'oversized key on set');
  throwsLoom(() => cache.has(huge), 'Oom', 'oversized key on has');
  throwsLoom(() => cache.getBytes(huge), 'Oom', 'oversized key on get');
  // The cache is still healthy after the failures.
  cache.set('ok', { fine: true });
  assert.deepEqual(cache.getSync('ok'), { fine: true });
  cache.close();
});

test('abort: a pre-aborted signal throws Aborted before any work', async () => {
  const cache = await open();
  cache.set('k', { v: 1 });
  const ctrl = new AbortController();
  ctrl.abort();

  await assert.rejects(
    () => cache.get('k', { signal: ctrl.signal }),
    (err) => {
      assert.ok(err instanceof LoomError);
      assert.equal(err.code, 'Aborted');
      return true;
    },
  );
  cache.close();
});

test('abort: a signal aborted during the loader rejects and stores nothing', async () => {
  const cache = await open();
  const ctrl = new AbortController();
  let loaderStarted = false;

  await assert.rejects(
    () =>
      cache.get('missing', {
        signal: ctrl.signal,
        loader: async () => {
          loaderStarted = true;
          ctrl.abort(); // abort while the loader is in flight
          return { v: 'should not be stored' };
        },
      }),
    (err) => {
      assert.ok(err instanceof LoomError);
      assert.equal(err.code, 'Aborted');
      return true;
    },
  );
  assert.equal(loaderStarted, true);
  assert.equal(cache.has('missing'), false, 'aborted get must not cache the loaded value');
  cache.close();
});

test('get() with a loader fills the cache on a miss (D4 orchestration)', async () => {
  const cache = await open();
  let calls = 0;
  const loader = async (key) => {
    calls += 1;
    return { loaded: key };
  };

  const first = await cache.get('a', { loader });
  assert.deepEqual(first, { loaded: 'a' });
  assert.equal(calls, 1);
  // Second get hits the cache — the loader must not run again.
  const second = await cache.get('a', { loader });
  assert.deepEqual(second, { loaded: 'a' });
  assert.equal(calls, 1, 'loader only runs on a miss');
  assert.equal(cache.getSync('a'), second, 'loader result was stored as a Ref');
  cache.close();
});

test('TTL expiry surfaces as a miss and the runtime reclaims its record', async () => {
  const cache = await open();
  cache.set('ttl', { v: 1 }, { ttlMs: 1 });
  assert.deepEqual(cache.getSync('ttl'), { v: 1 });

  await new Promise((r) => setTimeout(r, 5)); // let the host clock pass the TTL
  assert.equal(cache.getSync('ttl'), undefined, 'expired entry reads as a miss');
  assert.equal(cache.has('ttl'), false);
  assert.equal(cache.delete('ttl'), false, 'deleting an expired key is a miss');

  // The cache stays fully usable after the reclaim.
  cache.set('ttl', { v: 2 });
  assert.deepEqual(cache.getSync('ttl'), { v: 2 });
  cache.close();
});
