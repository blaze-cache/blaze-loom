/**
 * Generator cross-check (0.3.0 M2): the schema-derived bindings in `generated/` must
 * agree with the hand-maintained oracle in `js/abi-contract.mjs`. Two independent
 * sources, one contract — if they disagree, the gate fails rather than the consumer.
 *
 * Run: node --test js/test/
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ABI_NAME,
  ERROR_CODES,
  EXPECTED_ABI,
  EXPORTS,
  KINDS,
  STATS_FIELDS,
  bind,
} from '../../generated/bindings.mjs';
import { EXPECTED_EXPORTS, LOOM_ABI_EXPECTED } from '../abi-contract.mjs';

test('generated bindings and the pinned oracle agree on the ABI version', () => {
  assert.equal(EXPECTED_ABI, LOOM_ABI_EXPECTED, 'generated EXPECTED_ABI drifted from abi-contract');
  assert.equal(EXPECTED_ABI, 2, 'UTF-8 keys are ABI_VERSION 2 (ADR-0009)');
  assert.equal(ABI_NAME, 'loom-abi-v2');
});

test('generated bindings and the pinned oracle agree on the export set', () => {
  assert.deepEqual([...EXPORTS].sort(), [...EXPECTED_EXPORTS].sort());
});

test('schema-derived constants carry the pinned wire shapes', () => {
  assert.deepEqual(
    { ...ERROR_CODES },
    { OK: 0, MISS: 1, BAD_ARG: 2, STALE_VIEW: 3, CLOSED: 4, OOM: 5, INDEXES_DISABLED: 6 },
  );
  assert.deepEqual({ ...KINDS }, { Ref: 0, Bytes: 1 });
  assert.deepEqual([...STATS_FIELDS], [
    'hits', 'misses', 'evictions', 'expirations', 'invalidations', 'size', 'capacity',
  ]);
  assert.equal(STATS_FIELDS.length * 8, 56, 'seven u64 fields = the 56-byte stats struct');
});

test('bind accepts a complete instance and rejects a missing export', () => {
  const complete = Object.fromEntries(EXPORTS.map((name) => [
    name,
    name === 'memory' ? new WebAssembly.Memory({ initial: 1 }) : () => 0,
  ]));
  assert.doesNotThrow(() => bind({ exports: complete }));

  for (const missing of ['__blaze_cache_get_sync', 'memory']) {
    const partial = { exports: { ...complete } };
    delete partial.exports[missing];
    assert.throws(() => bind(partial), new RegExp(`missing export: ${missing}`));
  }

  assert.throws(() => bind(undefined), /WebAssembly.Instance/);
});
