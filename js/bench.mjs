#!/usr/bin/env node
/**
 * Perf gate (0.4.0 M6): the flat-ABI runtime vs the current wasm-bindgen engine.
 *
 * Budgets, set BEFORE measuring (0.4.0 plan / roadmap Phase 3):
 *   - hot reads and writes (set/get/has, 1 KB bytes): no worse than 20% below legacy
 *   - tag invalidation: no worse than 20% below legacy
 *   - query page: no worse than 2x slower (metadata only)
 *
 * Requires `dist/` (sh scripts/build.sh) and the monorepo checkout with a built
 * `packages/core/pkg` (wasm-pack output). Run:
 *
 *   node js/bench.mjs [path/to/blaze-cache]
 *
 * Results are recorded in docs/decisions/adoption-benchmarks.md.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BlazeCache } from '../dist/index.js';

const monorepo = resolve(process.argv[2] ?? '../blaze-cache');
const CAPACITY = 10_000;
const KEYS = 1_000;
const OBJECT = { id: 1, payload: 'x' };
const VALUE_1K = new Uint8Array(1024).fill(7);

/** Median-of-5 ops/sec after one warmup pass. */
function bench(iterations, fn) {
  for (let i = 0; i < iterations; i += 1) fn(i);
  const runs = [];
  for (let r = 0; r < 5; r += 1) {
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) fn(i);
    runs.push(performance.now() - start);
  }
  runs.sort((a, b) => a - b);
  return iterations / (runs[2] / 1000);
}

// ── the two engines ──────────────────────────────────────────────────────────

const legacyDir = join(monorepo, 'packages/core/pkg');
const legacyGlue = await import(pathToFileURL(join(legacyDir, 'blaze_cache_wasm.js')).href);
await legacyGlue.default({ module_or_path: await readFile(join(legacyDir, 'blaze_cache_wasm_bg.wasm')) });
const LegacyCache = legacyGlue.BlazeCache;

const oursBytes = await readFile(resolve('dist/blaze_cache_wasm.wasm'));

async function legacySuite() {
  const rows = {};
  {
    const cache = new LegacyCache(CAPACITY);
    rows['set ref'] = bench(KEYS, (i) => cache.set(`key:${i}`, OBJECT, null, []));
    for (let i = 0; i < KEYS; i += 1) cache.set(`hit:${i}`, OBJECT, null, []);
    rows['get hit'] = bench(KEYS, (i) => cache.get(`hit:${i}`));
    rows['has'] = bench(KEYS, (i) => cache.has(`hit:${i}`));
    cache.free();
  }
  {
    const cache = new LegacyCache(CAPACITY);
    const memory = LegacyCache.wasmMemory();
    rows['set 1KB bytes'] = bench(200, (i) => {
      const ptr = LegacyCache.bytesReserve(1024);
      new Uint8Array(memory.buffer, ptr, 1024).fill(7);
      cache.setBytes(`bin:${i}`, ptr, 1024, null, []);
    });
    rows['get 1KB bytes'] = bench(200, (i) => cache.getBytesCopy(`bin:${i}`));
    cache.free();
  }
  {
    const cache = new LegacyCache(CAPACITY);
    const populate = () => {
      for (let i = 0; i < KEYS; i += 1) cache.set(`tag:${i}`, OBJECT, null, ['bulk']);
    };
    rows['invalidate 1k tagged'] = benchInvalidate(populate, () => cache.invalidateTags(['bulk']));
    cache.free();
  }
  {
    const cache = new LegacyCache(CAPACITY);
    for (let i = 0; i < KEYS; i += 1) cache.set(`q:${i}`, OBJECT, null, []);
    cache.enableIndexes();
    rows['query page 100'] = bench(20, () =>
      cache.queryKeys(null, [], [], [], null, null, null, 100, null, true),
    );
    cache.free();
  }
  return rows;
}

async function ourSuite() {
  const rows = {};
  {
    const cache = await BlazeCache.open(oursBytes, { capacity: CAPACITY });
    rows['set ref'] = bench(KEYS, (i) => cache.set(`key:${i}`, OBJECT));
    for (let i = 0; i < KEYS; i += 1) cache.set(`hit:${i}`, OBJECT);
    rows['get hit'] = bench(KEYS, (i) => cache.getSync(`hit:${i}`));
    rows['has'] = bench(KEYS, (i) => cache.has(`hit:${i}`));
    cache.close();
  }
  {
    const cache = await BlazeCache.open(oursBytes, { capacity: CAPACITY });
    rows['set 1KB bytes'] = bench(200, (i) => cache.set(`bin:${i}`, VALUE_1K));
    rows['get 1KB bytes'] = bench(200, (i) => cache.getBytesCopy(`bin:${i}`));
    cache.close();
  }
  {
    const cache = await BlazeCache.open(oursBytes, { capacity: CAPACITY });
    const populate = () => {
      for (let i = 0; i < KEYS; i += 1) cache.set(`tag:${i}`, OBJECT, { tags: ['bulk'] });
    };
    rows['invalidate 1k tagged'] = benchInvalidate(populate, () => cache.invalidateTags('bulk'));
    cache.close();
  }
  {
    const cache = await BlazeCache.open(oursBytes, { capacity: CAPACITY });
    for (let i = 0; i < KEYS; i += 1) cache.set(`q:${i}`, OBJECT);
    cache.enableIndexes();
    rows['query page 100'] = bench(20, () => cache.queryKeys({ limit: 100, withTotal: true }));
    cache.close();
  }
  return rows;
}

/** Ops/sec for one invalidation of `KEYS` tagged entries (repopulated per run). */
function benchInvalidate(populate, invalidate) {
  const runs = [];
  for (let r = 0; r < 5; r += 1) {
    populate();
    const start = performance.now();
    invalidate();
    runs.push(performance.now() - start);
  }
  runs.sort((a, b) => a - b);
  return KEYS / (runs[2] / 1000);
}

// ── run and compare ─────────────────────────────────────────────────────────

const legacy = await legacySuite();
const ours = await ourSuite();

const BUDGET = {
  'set ref': 0.8,
  'get hit': 0.8,
  has: 0.8,
  'set 1KB bytes': 0.8,
  'get 1KB bytes': 0.8,
  'invalidate 1k tagged': 0.8,
  'query page 100': 0.5,
};

const fmt = (n) => `${Math.round(n).toLocaleString('en-US')}`.padStart(12);
console.log('workload                 legacy ops/s    flat ops/s   ratio   budget  result');
let failed = 0;
for (const label of Object.keys(BUDGET)) {
  const ratio = ours[label] / legacy[label];
  const ok = ratio >= BUDGET[label];
  if (!ok) failed += 1;
  console.log(
    `${label.padEnd(22)} ${fmt(legacy[label])} ${fmt(ours[label])} ${ratio.toFixed(2).padStart(8)} ${String(BUDGET[label]).padStart(7)}  ${ok ? 'ok' : 'OVER'}`,
  );
}
console.log(failed === 0 ? 'bench: PASS' : `bench: FAIL on ${failed} workload(s)`);
process.exit(failed === 0 ? 0 : 1);
