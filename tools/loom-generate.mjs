#!/usr/bin/env node
/**
 * Loom generator — derives the JS/TS bindings from `docs/decisions/blaze-v2.loom`.
 *
 * The schema is the contract, not this tool (roadmap, Phase 2 task 2):
 *
 *   1. parses the schema subset the bindings need — the `abi` line (name + pinned
 *      `ABI_VERSION`), the `[x.y.z]`-marked flat methods, `ErrorCode`, `Stats` and the
 *      documented value kinds;
 *   2. derives the flat export set (`__blaze_cache_<method>` for `resource Cache`
 *      methods, `__blaze_<name>` for top-level fns) plus ADR-0001's infrastructure
 *      exports (`__blaze_abi_version`, `__blaze_arena_alloc`, `__blaze_generation`,
 *      `memory`);
 *   3. verifies that set against the **actual wasm binary** — a schema export with no
 *      wasm counterpart, a wasm export the schema does not declare, or a kind mismatch
 *      fails the build loudly;
 *   4. emits `generated/bindings.mjs` (wire values), `generated/bindings.d.mts` (wire
 *      types) and `generated/api.d.ts` (the public API, ADR-0005). Deterministic: sorted
 *      output, no timestamps, no absolute paths.
 *
 * Usage:
 *   node tools/loom-generate.mjs [--check] [path/to/blaze_cache_wasm.wasm]
 *
 *   --check   regenerate in memory and fail if the committed files differ (no write).
 *
 * The wasm build must exist first (cargo build --release --target wasm32-unknown-unknown);
 * the default path is the release artifact the gate optimizes with wasm-opt.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const SCHEMA_REL = 'docs/decisions/blaze-v2.loom';
const SCHEMA = join(root, SCHEMA_REL);
const OUT_DIR = join(root, 'generated');
const DEFAULT_WASM = join(root, 'target/wasm32-unknown-unknown/release/blaze_cache_wasm.wasm');

/**
 * ADR-0001's infrastructure exports: host-facing surface the schema's high-level
 * methods do not name (the schema declares `alias Generation` but no `fn generation`,
 * and the arena/abi-version have no method form). Cross-checked against the hand-pinned
 * list in `js/abi-contract.mjs` by `js/test/generator.test.mjs`.
 */
const INFRASTRUCTURE_EXPORTS = [
  '__blaze_abi_version',
  '__blaze_arena_alloc',
  '__blaze_generation',
  '__blaze_scratch_reserve',
  '__blaze_tag_scratch_reserve',
  '__blaze_cache_get_raw',
  '__blaze_cache_has_raw',
  '__blaze_cache_set_raw',
  '__blaze_cache_set_raw_one_tag',
  '__blaze_cache_set_raw_tags',
  '__blaze_cache_delete_raw',
  'memory',
];

/**
 * Flat lowering of every export, per the 0.2.0 plan § "Flat export surface" /
 * ADR-0004. The schema declares high-level signatures (`open(config) -> Cache`);
 * these are the wire signatures `index.d.ts` types. u32/i32 → number, u64 → bigint,
 * f64 → number. Every expected export must have an entry and vice versa.
 * @type {Record<string, { params?: string[], ret?: string, memory?: boolean }>}
 */
const FLAT_SIGNATURES = {
  __blaze_abi_version: { params: [], ret: 'number' },
  __blaze_arena_alloc: { params: ['len: number'], ret: 'number' },
  __blaze_cache_open: { params: ['config_ptr: number', 'config_len: number'], ret: 'number' },
  __blaze_cache_get_sync: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_peek: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_ttl: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_touch: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'ttl_present: number', 'ttl_ms: bigint'],
    ret: 'number',
  },
  __blaze_cache_get_many: {
    params: ['id: number', 'keys_ptr: number', 'keys_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_has_many: {
    params: ['id: number', 'keys_ptr: number', 'keys_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_delete_many: {
    params: ['id: number', 'keys_ptr: number', 'keys_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_set_many: {
    params: ['id: number', 'entries_ptr: number', 'entries_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_set: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'kind: number', 'value_ref_or_ptr: number', 'value_len: number', 'ttl_ms: bigint', 'tags_ptr: number', 'tags_len: number'],
    ret: 'number',
  },
  __blaze_cache_has: { params: ['id: number', 'key_ptr: number', 'key_len: number'], ret: 'number' },
  __blaze_cache_delete: { params: ['id: number', 'key_ptr: number', 'key_len: number'], ret: 'number' },
  __blaze_cache_stats: { params: ['id: number', 'out_ptr: number', 'out_cap: number'], ret: 'number' },
  __blaze_cache_close: { params: ['id: number'], ret: 'number' },
  __blaze_generation: { params: ['id: number'], ret: 'bigint' },
  __blaze_scratch_reserve: { params: ['len: number'], ret: 'number' },
  __blaze_tag_scratch_reserve: { params: ['len: number'], ret: 'number' },
  __blaze_cache_get_raw: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_has_raw: {
    params: ['id: number', 'key_ptr: number', 'key_len: number'],
    ret: 'number',
  },
  __blaze_cache_set_raw: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'kind: number', 'value_ref_or_ptr: number', 'value_len: number', 'ttl_ms: bigint'],
    ret: 'number',
  },
  __blaze_cache_set_raw_one_tag: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'kind: number', 'value_ref_or_ptr: number', 'value_len: number', 'ttl_ms: bigint', 'tag_ptr: number', 'tag_len: number'],
    ret: 'number',
  },
  __blaze_cache_set_raw_tags: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'kind: number', 'value_ref_or_ptr: number', 'value_len: number', 'ttl_ms: bigint', 'tags_ptr: number', 'tags_len: number'],
    ret: 'number',
  },
  __blaze_cache_delete_raw: {
    params: ['id: number', 'key_ptr: number', 'key_len: number'],
    ret: 'number',
  },
  __blaze_cache_enable_ids: { params: ['id: number'], ret: 'number' },
  __blaze_cache_set_meta: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'ttl_ms: bigint', 'tags_ptr: number', 'tags_len: number', 'out_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_set_many_meta: {
    params: ['id: number', 'request_ptr: number', 'request_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_get_by_id: { params: ['id: number', 'entry_id: number'], ret: 'number' },
  __blaze_cache_peek_by_id: { params: ['id: number', 'entry_id: number'], ret: 'number' },
  __blaze_cache_has_by_id: { params: ['id: number', 'entry_id: number'], ret: 'number' },
  __blaze_cache_record_miss: { params: ['id: number'], ret: 'number' },
  __blaze_cache_entry_meta: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_entries_meta: {
    params: ['id: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_entry: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_entries: {
    params: ['id: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_tags_of: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_has_tag: {
    params: ['id: number', 'key_ptr: number', 'key_len: number', 'tag_ptr: number', 'tag_len: number'],
    ret: 'number',
  },
  __blaze_cache_keys: {
    params: ['id: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_keys_with_tag: {
    params: ['id: number', 'tag_ptr: number', 'tag_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_invalidate_tags: {
    params: ['id: number', 'tags_ptr: number', 'tags_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_enable_indexes: { params: ['id: number'], ret: 'number' },
  __blaze_cache_query_keys: {
    params: ['id: number', 'filter_ptr: number', 'filter_len: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_query_count: {
    params: ['id: number', 'filter_ptr: number', 'filter_len: number', 'out_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_set_drop_tracking: { params: ['id: number', 'enabled: number'], ret: 'number' },  __blaze_cache_drain_drops: {
    params: ['id: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_cache_reset_stats: { params: ['id: number'], ret: 'number' },
  __blaze_cache_size: { params: ['id: number', 'out_ptr: number'], ret: 'number' },
  __blaze_cache_capacity: { params: ['id: number', 'out_ptr: number'], ret: 'number' },
  __blaze_cache_clear: { params: ['id: number'], ret: 'number' },
  __blaze_cache_prune: {
    params: ['id: number', 'out_ptr: number', 'out_cap: number', 'out_len_ptr: number'],
    ret: 'number',
  },
  __blaze_tick: { params: ['now_ms: number'], ret: 'void' },
  memory: { memory: true },
};

/**
 * Schema method → TypeScript public-API signature (ADR-0005). The schema declares the
 * high-level contract (`get_sync(borrow self, key: Key) -> Option<Value>`); this table is
 * the documented TS lowering. Every `resource Cache` method must have an entry — a schema
 * method with no mapping fails the build, forcing the API to follow the schema.
 * @type {Record<string, string>}
 */
const API_SIGNATURES = {
  open: 'static open(source: WasmSource, options?: BlazeCacheOptions): Promise<BlazeCache>',
  get_sync: 'getSync<T>(key: KeyInput): T | undefined',
  get: 'get<T>(key: KeyInput, options?: GetOptions): Promise<T | undefined>',
  set: 'set(key: KeyInput, value: ValueInput, options?: SetOptions): void',
  has: 'has(key: KeyInput): boolean',
  delete: 'delete(key: KeyInput): boolean',
  peek: 'peek<T>(key: KeyInput): T | undefined',
  ttl: 'ttl(key: KeyInput): number | null | undefined',
  touch: 'touch(key: KeyInput, options?: { ttlMs?: number }): boolean',
  get_many: 'getMany<T>(keys: KeyInput[]): (T | undefined)[]',
  has_many: 'hasMany(keys: KeyInput[]): boolean[]',
  delete_many: 'deleteMany(keys: KeyInput[]): boolean[]',
  set_many: 'setMany(entries: { key: KeyInput; value: ValueInput; ttlMs?: number; tags?: string[] }[]): void',
  enable_ids: 'enableIds(): void',
  set_meta: 'setMeta(key: KeyInput, options?: SetOptions): number',
  set_many_meta: 'setManyMeta(entries: { key: KeyInput; ttlMs?: number; tags?: string[] }[]): number[]',
  get_by_id: 'getById(id: number): boolean',
  peek_by_id: 'peekById(id: number): boolean',
  has_by_id: 'hasById(id: number): boolean',
  record_miss: 'recordMiss(): void',
  entry_meta: 'entryMeta(key: KeyInput): EntryMeta | undefined',
  entries_meta: 'entriesMeta(): EntryMeta[]',
  entry: 'entry(key: KeyInput): Entry | undefined',
  entries: 'entries(): Entry[]',
  tags_of: 'tagsOf(key: KeyInput): string[]',
  has_tag: 'hasTag(key: KeyInput, tag: string): boolean',
  keys: 'keys(): string[]',
  keys_with_tag: 'keysWithTag(tag: string): string[]',
  invalidate_tags: 'invalidateTags(...tags: string[]): string[]',
  enable_indexes: 'enableIndexes(): void',
  query_keys: 'queryKeys(filter?: QueryFilter): QueryKeysPage',
  query_count: 'queryCount(filter?: Omit<QueryFilter, "limit">): number',
  set_drop_tracking: 'setDropTracking(enabled: boolean): void',
  drain_drops: 'drainDrops(): DropEvent[]',
  reset_stats: 'resetStats(): void',
  size: 'size(): number',
  capacity: 'capacity(): number',
  clear: 'clear(): void',
  prune: 'prune(): string[]',
  stats: 'stats(): Stats',
  close: 'close(): void',
};

/**
 * Runtime-only additions that are NOT in the schema (the wire contract is frozen at
 * loom-abi-v2 — 0.3.0's acceptance criteria require `blaze-v2.loom` untouched). Both are
 * documented in ADR-0005 as TS-side sugar over `get_sync`.
 */
const API_EXTRA_SIGNATURES = [
  'getBytes(key: KeyInput): BlazeBytesView | undefined',
  'getBytesCopy(key: KeyInput): Uint8Array | undefined',
  'peekBytes(key: KeyInput): BlazeBytesView | undefined',
  'getManyBytes(keys: KeyInput[]): (BlazeBytesView | undefined)[]',
];

/** Fail loudly with an actionable message (the gate must never guess). */
function fail(msg) {
  console.error(`loom-generate: ERROR: ${msg}`);
  process.exit(1);
}

/**
 * Parse the schema subset the bindings need.
 * @param {string} text
 */
function parseSchema(text) {
  const lines = text.split('\n');
  const at = (i) => `${SCHEMA_REL}:${i + 1}`;

  // ── `abi "name"` + the pinned Rust ABI_VERSION in its comment ────────────────
  const abiIdx = lines.findIndex((l) => /^\s*abi\s+"/.test(l));
  if (abiIdx === -1) fail(`no \`abi "..."\` declaration found in ${SCHEMA_REL}`);
  const abiName = lines[abiIdx].match(/^\s*abi\s+"([^"]+)"/)[1];
  const abiVersion = lines[abiIdx].match(/ABI_VERSION\s*=\s*(\d+)/);
  if (!abiVersion) {
    fail(`${at(abiIdx)}: the \`abi\` line must pin \`ABI_VERSION = N\` in its comment`);
  }
  const expectedAbi = Number(abiVersion[1]);

  // ── flat methods: [x.y.z]-marked fns inside/outside a resource block ─────────
  /** @type {{ name: string, export: string }[]} */
  const methods = [];
  /** All `resource Cache` methods (marked or not) — the public API surface, incl. TS-side `get`. */
  const apiMethods = [];
  /** @type {string | null} */
  let resource = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].split('//')[0]; // strip comments before looking for markers
    if (/^resource\s+\w+/.test(line)) {
      resource = line.match(/^resource\s+(\w+)/)[1];
      continue;
    }
    if (resource !== null && /^\}/.test(line)) {
      resource = null;
      continue;
    }
    const fn = line.match(/^\s*fn\s+(\w+)\s*\(/);
    if (!fn) continue;
    const name = fn[1];
    if (resource !== null) apiMethods.push(name);
    if (!/\[\d+\.\d+\.\d+\]/.test(line)) continue; // unmarked fns lower to TS (D4), not wasm
    const exportName = resource !== null
      ? `__blaze_${resource.toLowerCase()}_${name}`
      : `__blaze_${name}`;
    methods.push({ name, export: exportName });
  }
  if (methods.length === 0) {
    fail(`no \`[x.y.z]\`-marked flat methods found in ${SCHEMA_REL} — has the schema changed shape?`);
  }
  if (apiMethods.length === 0) {
    fail(`no methods found inside \`resource Cache\` in ${SCHEMA_REL}`);
  }

  // ── `enum ErrorCode : i32` ────────────────────────────────────────────────────
  const enumIdx = lines.findIndex((l) => /^\s*enum\s+ErrorCode\b/.test(l));
  if (enumIdx === -1) fail(`no \`enum ErrorCode : i32\` found in ${SCHEMA_REL}`);
  if (!/enum\s+ErrorCode\s*:\s*i32/.test(lines[enumIdx])) {
    fail(`${at(enumIdx)}: ErrorCode must be declared \`: i32\` (one stable wire enum)`);
  }
  /** @type {[string, number][]} */
  const errorCodes = [];
  for (let i = enumIdx + 1; i < lines.length; i++) {
    const line = lines[i].split('//')[0];
    if (/^\}/.test(line)) break;
    const pair = line.match(/^\s*(\w+)\s*=\s*(\d+)\s*,?/);
    if (pair) errorCodes.push([pair[1], Number(pair[2])]);
  }
  if (errorCodes.length === 0) fail(`${at(enumIdx)}: ErrorCode enum has no members`);

  // ── `struct Stats` — field names in order, every one a u64 ────────────────────
  const statsIdx = lines.findIndex((l) => /^\s*struct\s+Stats\b/.test(l));
  if (statsIdx === -1) fail(`no \`struct Stats\` found in ${SCHEMA_REL}`);
  /** @type {{ name: string, type: string }[]} */
  const stats = [];
  for (let i = statsIdx + 1; i < lines.length; i++) {
    const line = lines[i].split('//')[0];
    if (/^\}/.test(line)) break;
    const field = line.match(/^\s*(\w+)\s*:\s*(\w+)\s*,?/);
    if (field) stats.push({ name: field[1], type: field[2] });
  }
  if (stats.length === 0) fail(`${at(statsIdx)}: Stats struct has no fields`);
  for (const f of stats) {
    if (f.type !== 'u64') {
      fail(`${at(statsIdx)}: Stats.${f.name} is \`${f.type}\`, expected \`u64\` (fixed 56-byte layout)`);
    }
  }

  // ── value kinds from the `alias Value` documentation (ADR-0003) ──────────────
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const line of lines) {
    const m = line.match(/kind\s+(\d+)\s*=\s*(\w+)/);
    if (m) kinds[m[2]] = Number(m[1]);
  }
  if (kinds.Ref !== 0 || kinds.Bytes !== 1) {
    fail(`value kinds drifted: expected kind 0 = Ref and kind 1 = Bytes, got ${JSON.stringify(kinds)}`);
  }

  // ── derived export set ───────────────────────────────────────────────────────
  const exports = [...new Set([...methods.map((m) => m.export), ...INFRASTRUCTURE_EXPORTS])].sort();

  return { abiName, expectedAbi, methods, apiMethods, errorCodes, stats, kinds, exports };
}

/**
 * Verify the schema-derived export set against the actual wasm binary's export section.
 * @param {WebAssembly.Module} mod
 * @param {string[]} expected
 */
function verifyWasmExports(mod, expected) {
  const actual = WebAssembly.Module.exports(mod);
  const byName = new Map(actual.map((e) => [e.name, e.kind]));
  const problems = [];

  for (const name of expected) {
    const kind = byName.get(name);
    if (kind === undefined) {
      problems.push(`missing export: ${name} (schema declares it, wasm does not provide it)`);
    } else if (name === 'memory') {
      if (kind !== 'memory') problems.push(`memory export has kind "${kind}", expected "memory"`);
    } else if (kind !== 'function') {
      problems.push(`${name} has kind "${kind}", expected "function"`);
    }
  }
  for (const name of byName.keys()) {
    if (!expected.includes(name)) {
      problems.push(`unknown export: ${name} (wasm provides it, schema does not declare it)`);
    }
  }

  if (problems.length > 0) {
    fail(`export set drifted from ${SCHEMA_REL}:\n  - ${problems.join('\n  - ')}`);
  }
}

/** @param {ReturnType<typeof parseSchema>} c */
function renderBindings(c) {
  const codes = c.errorCodes
    .map(([name, value]) => `  ${name}: ${value},`)
    .join('\n');
  const kinds = Object.entries(c.kinds)
    .sort((a, b) => a[1] - b[1])
    .map(([name, value]) => `  ${name}: ${value},`)
    .join('\n');
  const stats = c.stats.map((f) => `'${f.name}'`).join(', ');
  const exports = c.exports.map((n) => `'${n}'`).join(', ');

  return `// Generated by tools/loom-generate.mjs from ${SCHEMA_REL} — do not edit.
// Regenerate: node tools/loom-generate.mjs   |   verify no diff: node tools/loom-generate.mjs --check

/** Schema file this output was generated from. */
export const SCHEMA = '${SCHEMA_REL}';
/** ABI name declared by the schema's \`abi\` line. */
export const ABI_NAME = '${c.abiName}';
/** ABI version the schema pins — the host must match this before any other call. */
export const EXPECTED_ABI = ${c.expectedAbi};

/** Flat error codes from the schema's \`enum ErrorCode : i32\`. Exports return \`-code\`; OK is 0. */
export const ERROR_CODES = Object.freeze({
${codes}
});

/** Value kinds accepted by \`set\`, from the schema's \`alias Value\` docs (ADR-0003). */
export const KINDS = Object.freeze({
${kinds}
});

/** The little-endian \`u64\` fields of the 56-byte stats struct, in schema order. */
export const STATS_FIELDS = Object.freeze([${stats}]);

/** The exact flat export surface: schema-derived methods + ADR-0001 infrastructure exports. */
export const EXPORTS = Object.freeze([${exports}]);

/**
 * Validate the instance's export set against EXPORTS and return its exports.
 * Throws on any missing/mis-kinded export. The ABI *version* is checked separately
 * via \`checkAbi\` from \`js/abi-contract.mjs\` (or the runtime's \`instantiate\`).
 * @param {WebAssembly.Instance} instance
 * @returns {WebAssembly.Exports}
 */
export function bind(instance) {
  const e = instance?.exports;
  if (!e) throw new Error('bind: a WebAssembly.Instance with exports is required');
  for (const name of EXPORTS) {
    if (name === 'memory') {
      if (!(e.memory instanceof WebAssembly.Memory)) throw new Error('bind: missing export: memory');
    } else if (typeof e[name] !== 'function') {
      throw new Error(\`bind: missing export: \${name}\`);
    }
  }
  return e;
}
`;
}

/** @param {ReturnType<typeof parseSchema>} c */
function renderDts(c) {
  const codeNames = c.errorCodes.map(([name]) => `'${name}'`).join(' | ');
  const codeTypes = c.errorCodes.map(([name, value]) => `  ${name}: ${value};`).join('\n');
  const kindTypes = Object.entries(c.kinds)
    .sort((a, b) => a[1] - b[1])
    .map(([name, value]) => `  ${name}: ${value};`)
    .join('\n');
  const statNames = c.stats.map((f) => `'${f.name}'`).join(' | ');
  const statIface = c.stats.map((f) => `  ${f.name}: bigint;`).join('\n');
  const statsTuple = c.stats.map((f) => `'${f.name}'`).join(', ');
  const exportsTuple = c.exports.map((n) => `'${n}'`).join(', ');

  const flat = c.exports.map((name) => {
    const sig = FLAT_SIGNATURES[name];
    if (!sig) fail(`no flat signature for expected export "${name}" — update FLAT_SIGNATURES`);
    if (sig.memory) return '  memory: WebAssembly.Memory;';
    return `  ${name}(${sig.params.join(', ')}): ${sig.ret};`;
  }).join('\n');

  return `// Generated by tools/loom-generate.mjs from ${SCHEMA_REL} — do not edit.
// Regenerate: node tools/loom-generate.mjs   |   verify no diff: node tools/loom-generate.mjs --check

/** Schema file this output was generated from. */
export declare const SCHEMA: '${SCHEMA_REL}';
/** ABI name declared by the schema's \`abi\` line. */
export declare const ABI_NAME: '${c.abiName}';
/** ABI version the schema pins — the host must match this before any other call. */
export declare const EXPECTED_ABI: ${c.expectedAbi};

/** Flat error codes (schema \`enum ErrorCode : i32\`); exports return \`-code\`, OK is 0. */
export type ErrorCodeName = ${codeNames};
export declare const ERROR_CODES: Readonly<{
${codeTypes}
}>;

/** Value kinds accepted by \`set\` (ADR-0003). */
export type KindName = ${Object.keys(c.kinds).sort().map((n) => `'${n}'`).join(' | ')};
export declare const KINDS: Readonly<{
${kindTypes}
}>;

/** Field names of the 56-byte stats struct, in schema order. */
export type StatsField = ${statNames};
export interface Stats {
${statIface}
}
export declare const STATS_FIELDS: readonly [${statsTuple}];

/** The exact flat export surface: schema-derived methods + ADR-0001 infrastructure exports. */
export type ExportName = ${c.exports.map((n) => `'${n}'`).join(' | ')};
export declare const EXPORTS: readonly [${exportsTuple}];

/** The typed flat exports the schema + ADR-0004 lowering promise. */
export interface FlatExports {
${flat}
}

/**
 * Validate the instance's export set against EXPORTS and return its exports.
 * Throws on any missing/mis-kinded export; check the ABI version separately
 * (\`checkAbi\` from \`js/abi-contract.mjs\`, or the runtime's \`instantiate\`).
 */
export declare function bind(instance: WebAssembly.Instance): FlatExports;
`;
}

/**
 * The public API declaration file: `resource Cache` methods (via `API_SIGNATURES`) plus
 * ADR-0005's supporting types. Schema-derived pieces (Stats, ErrorCode, EXPECTED_ABI)
 * come from the same parse as the wire bindings — one schema, both files.
 * @param {ReturnType<typeof parseSchema>} c
 */
function renderApiDts(c) {
  const missing = c.apiMethods.filter((m) => !API_SIGNATURES[m]);
  if (missing.length > 0) {
    fail(`no TS API mapping for schema method(s): ${missing.join(', ')} — update API_SIGNATURES`);
  }
  // `static …` signatures belong on the class (e.g. `open`), the rest are instance methods.
  // The static side is rendered as an interface (`BlazeCacheClass`), and `static` is only
  // legal in a class declaration — the prefix is stripped there.
  const isStatic = (m) => API_SIGNATURES[m].startsWith('static ');
  const methods = [
    ...c.apiMethods.filter((m) => !isStatic(m)).map((m) => `  ${API_SIGNATURES[m]};`),
    ...API_EXTRA_SIGNATURES.map((s) => `  ${s};`),
  ].join('\n');
  const statics = c.apiMethods
    .filter(isStatic)
    .map((m) => `  ${API_SIGNATURES[m].slice('static '.length)};`)
    .join('\n');

  const codeNames = c.errorCodes.map(([name]) => `'${name}'`).join(' | ');
  const codeTypes = c.errorCodes.map(([name, value]) => `  ${name}: ${value};`).join('\n');
  const statIface = c.stats.map((f) => `  ${f.name}: bigint;`).join('\n');
  const statUnion = c.stats.map((f) => `'${f.name}'`).join(' | ');
  const statsTuple = c.stats.map((f) => `'${f.name}'`).join(', ');

  return `// Generated by tools/loom-generate.mjs from ${SCHEMA_REL} — do not edit.
// Public API types for @blaze-cache/wasm (ADR-0005). Regenerate: node tools/loom-generate.mjs

/** Schema file this output was generated from. */
export declare const SCHEMA: '${SCHEMA_REL}';
/** ABI name declared by the schema's \`abi\` line. */
export declare const ABI_NAME: '${c.abiName}';
/** ABI version the schema pins — the host must match this before any other call. */
export declare const EXPECTED_ABI: ${c.expectedAbi};

/** Flat error codes (schema \`enum ErrorCode : i32\`); exports return \`-code\`, OK is 0. */
export type ErrorCodeName = ${codeNames};
export declare const ERROR_CODES: Readonly<{
${codeTypes}
}>;

/** The seven little-endian \`u64\` fields of the 56-byte stats struct, in schema order. */
export type StatsField = ${statUnion};
export interface Stats {
${statIface}
}
export declare const STATS_FIELDS: readonly [${statsTuple}];

/** A key: a string (UTF-8 encoded by the runtime) or raw bytes. */
export type KeyInput = string | Uint8Array;
/** A value: any object (stored as a \`Ref\` handle, ADR-0003) or bytes (\`Uint8Array\`). */
export type ValueInput = unknown;
/** Where the wasm module comes from. */
export type WasmSource = BufferSource | URL | string | WebAssembly.Module;

export interface SetOptions {
  /** Per-entry TTL in milliseconds; 0/omitted = no expiry. */
  ttlMs?: number;
  tags?: string[];
}
export interface GetOptions {
  signal?: AbortSignal;
  /** Called on a miss; must return an object (\`Uint8Array\` → BadArg — use \`getBytes\`). */
  loader?: Loader;
}
export type Loader = (key: string, signal?: AbortSignal) => Promise<ValueInput | undefined>;
export interface BlazeCacheOptions {
  /** Max entries (engine clamps to >= 1). */
  capacity?: number;
  /** Defaults to the generated EXPECTED_ABI; a mismatch throws AbiMismatch. */
  expectedAbi?: number;
}

/**
 * A \`view<buffer>\` over a Bytes result: zero-copy \`bytes\` accessor that is rebuilt when
 * \`memory.buffer\` swaps and throws \`StaleView\` after any cache mutation. \`slice()\` returns
 * a detached copy (a materialized snapshot survives later mutations).
 */
export interface BlazeBytesView {
  readonly byteLength: number;
  readonly bytes: Uint8Array;
  slice(): Uint8Array;
}

/** Metadata of one live entry (the Meta record, ADR-0008). */
export interface EntryMeta {
  key: string;
  id: number;
  ttlMs: number | null;
  tags: string[];
}

/** One live entry: metadata plus its stored value (a Ref object or a bytes copy). */
export interface Entry extends EntryMeta {
  value: ValueInput;
}

/** An engine-initiated drop (eviction or expiry), from \`drainDrops()\`. */
export interface DropEvent {
  id: number;
  reason: 'evict' | 'expire';
  key: string;
  value: ValueInput;
}

/** Metadata-only query filter (ADR-0008 C). */
export interface QueryFilter {
  prefix?: string;
  tagsAny?: string[];
  tagsAll?: string[];
  tagsNone?: string[];
  ttlMinMs?: number;
  ttlMaxMs?: number;
  keys?: string[];
  /** Required page size (positive integer). */
  limit: number;
  cursor?: string;
  withTotal?: boolean;
}

export interface QueryRow {
  key: string;
  ttlMs: number | null;
  tags: string[];
}

export interface QueryKeysPage {
  rows: QueryRow[];
  nextCursor: string | null;
  total?: number;
}

/** The typed cache API (schema \`resource Cache\`, lowered per ADR-0005). */
export interface BlazeCache {
${methods}
}

export interface BlazeCacheClass {
${statics}
}
export declare const BlazeCache: BlazeCacheClass;

/** Convenience factory: \`createBlazeCache({ source, capacity })\` — \`wasmUrl\` is an
 *  accepted alias for \`source\` (the roadmap's greenfield example uses it). */
export type CreateBlazeCacheOptions = BlazeCacheOptions &
  ({ source: WasmSource; wasmUrl?: never } | { source?: never; wasmUrl: string | URL });
export declare function createBlazeCache(options: CreateBlazeCacheOptions): Promise<BlazeCache>;
`;
}

// ── CLI ────────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const check = args.includes('--check');
const wasmArg = args.find((a) => !a.startsWith('--'));
const wasmPath = resolve(wasmArg ?? DEFAULT_WASM);

const schemaText = await readFile(SCHEMA, 'utf8').catch((e) => fail(`cannot read ${SCHEMA_REL}: ${e.message}`));
const contract = parseSchema(schemaText);

const wasmBytes = await readFile(wasmPath).catch(() =>
  fail(`wasm not found at ${relative(root, wasmPath) || wasmPath} — run \`cargo build --release --target wasm32-unknown-unknown\` first`),
);
const mod = await WebAssembly.compile(wasmBytes).catch((e) => fail(`cannot compile ${wasmPath}: ${e.message}`));
verifyWasmExports(mod, contract.exports);

const outputs = new Map([
  ['bindings.mjs', renderBindings(contract)],
  ['bindings.d.mts', renderDts(contract)],
  ['api.d.ts', renderApiDts(contract)],
]);

if (check) {
  let stale = [];
  for (const [name, content] of outputs) {
    const onDisk = await readFile(join(OUT_DIR, name), 'utf8').catch(() => null);
    if (onDisk !== content) stale.push(name);
  }
  if (stale.length > 0) {
    fail(`${stale.map((f) => `generated/${f}`).join(', ')} out of date — run \`node tools/loom-generate.mjs\``);
  }
  console.log(`loom-generate --check: generated/ is up to date (${contract.exports.length} exports, ABI_VERSION=${contract.expectedAbi})`);
} else {
  await mkdir(OUT_DIR, { recursive: true });
  for (const [name, content] of outputs) {
    await writeFile(join(OUT_DIR, name), content);
  }
  console.log(`loom-generate: ${contract.exports.length} exports from ${SCHEMA_REL} (ABI_VERSION=${contract.expectedAbi}) → generated/{bindings.mjs,bindings.d.mts,api.d.ts}`);
}
