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
export const LOOM_ABI_EXPECTED = 1;

/** The exact export surface `loom-abi-v2` pins (0.2.0 plan § "Flat export surface"). */
export const EXPECTED_EXPORTS = [
  '__blaze_abi_version',
  '__blaze_arena_alloc',
  '__blaze_cache_close',
  '__blaze_cache_delete',
  '__blaze_cache_delete_many',
  '__blaze_cache_delete_raw',
  '__blaze_cache_get_many',
  '__blaze_cache_get_raw',
  '__blaze_cache_get_sync',
  '__blaze_cache_has',
  '__blaze_cache_has_many',
  '__blaze_cache_open',
  '__blaze_cache_peek',
  '__blaze_cache_set',
  '__blaze_cache_set_many',
  '__blaze_cache_set_raw',
  '__blaze_cache_set_raw_one_tag',
  '__blaze_cache_set_raw_tags',
  '__blaze_cache_stats',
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
