/**
 * Public entry point for `@blaze-cache/wasm` (ADR-0005 surface, ADR-0006 package).
 *
 * Everything re-exported here is the pinned contract: the `BlazeCache` class, the
 * `createBlazeCache` factory, the typed error, and the schema-derived constants/types.
 * The flat wire bindings stay internal — consumers never touch `__blaze_*` exports.
 */
export { BlazeCache, createBlazeCache } from './js/runtime/cache.ts';
export { LoomError } from './js/runtime/errors.ts';
export type { LoomErrorCode } from './js/runtime/errors.ts';
export { instantiate } from './js/runtime/instantiate.ts';
export { BlazeBytesView } from './js/runtime/view.ts';

// Schema-derived constants (generated from `blaze-v2.loom` — one schema, both files).
export { ERROR_CODES, EXPECTED_ABI, KINDS, STATS_FIELDS } from './generated/bindings.mjs';

// Public types (generated `api.d.ts`).
export type {
  BlazeCache as BlazeCacheApi,
  BlazeCacheOptions,
  BlazeBytesView as BlazeBytesViewApi,
  CreateBlazeCacheOptions,
  ErrorCodeName,
  GetOptions,
  KeyInput,
  Loader,
  SetOptions,
  Stats,
  StatsField,
  ValueInput,
  WasmSource,
} from './generated/api.js';
