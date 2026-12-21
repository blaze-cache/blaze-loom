/**
 * The pinned `loom-abi-v2` host contract, shared by:
 *
 *   - `js/abi-check.mjs`              — behavioural gate against the release wasm
 *   - `js/test/generator.test.mjs`    — cross-check of the generated bindings (0.3.0 M2)
 *   - `js/runtime/` (0.3.0)           — `instantiate({ expectedAbi })` reuses `checkAbi`
 *
 * This file is **hand-maintained on purpose**: it is the independent oracle the
 * schema-derived generated bindings are checked against. Do not derive anything
 * here from `blaze-v2.loom` — if the two disagree, the gate must fail.
 *
 * Zero dependencies and no `node:*` imports: the 0.3.0 runtime imports `checkAbi`
 * from this file in the browser too.
 */

/** Expected value of `ABI_VERSION` — the Rust constant is pinned to the same number. */
export const LOOM_ABI_EXPECTED = 2;

/** The exact export surface `loom-abi-v2` pins (0.2.0 plan § "Flat export surface"). */
export const EXPECTED_EXPORTS = [
  '__blaze_abi_version',
  '__blaze_arena_alloc',
  '__blaze_cache_capacity',
  '__blaze_cache_clear',
  '__blaze_cache_close',
  '__blaze_cache_delete',
  '__blaze_cache_delete_many',
  '__blaze_cache_delete_raw',
  '__blaze_cache_drain_drops',
  '__blaze_cache_enable_ids',
  '__blaze_cache_enable_indexes',
  '__blaze_cache_entries',
  '__blaze_cache_entries_meta',
  '__blaze_cache_entry',
  '__blaze_cache_entry_meta',
  '__blaze_cache_get_by_id',
  '__blaze_cache_get_many',
  '__blaze_cache_get_raw',
  '__blaze_cache_get_sync',
  '__blaze_cache_has',
  '__blaze_cache_has_by_id',
  '__blaze_cache_has_many',
  '__blaze_cache_has_raw',
  '__blaze_cache_has_tag',
  '__blaze_cache_invalidate_tags',
  '__blaze_cache_keys',
  '__blaze_cache_keys_with_tag',
  '__blaze_cache_open',
  '__blaze_cache_peek',
  '__blaze_cache_peek_by_id',
  '__blaze_cache_prune',
  '__blaze_cache_query_count',
  '__blaze_cache_query_keys',
  '__blaze_cache_record_miss',
  '__blaze_cache_reset_stats',
  '__blaze_cache_set',
  '__blaze_cache_set_drop_tracking',
  '__blaze_cache_set_many',
  '__blaze_cache_set_many_meta',
  '__blaze_cache_set_meta',
  '__blaze_cache_set_raw',
  '__blaze_cache_set_raw_one_tag',
  '__blaze_cache_set_raw_tags',
  '__blaze_cache_size',
  '__blaze_cache_stats',
  '__blaze_cache_tags_of',
  '__blaze_cache_touch',
  '__blaze_cache_ttl',
  '__blaze_generation',
  '__blaze_scratch_reserve',
  '__blaze_tag_scratch_reserve',
  '__blaze_tick',
  'memory',
].sort();

/**
 * Check the module's exported ABI version against `expected`, failing loudly on skew.
 * @param {WebAssembly.Instance} instance
 * @param {number} expected
 * @returns {number} the host's ABI version
 */
export function checkAbi(instance, expected) {
  const hostAbi = instance.exports.__blaze_abi_version?.();

  if (typeof hostAbi !== 'number') {
    throw new Error('the wasm module must export __blaze_abi_version()');
  }
  if (hostAbi !== expected) {
    throw new Error(`ABI version mismatch: host=${hostAbi} expected=${expected}`);
  }

  return hostAbi;
}
