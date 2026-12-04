/**
 * `instantiate(source, { expectedAbi })` — fetch/compile/instance the flat-ABI module and
 * check the ABI version **before any other call** (roadmap invariant). Logic lifted from
 * `js/abi-check.mjs` via `js/abi-contract.mjs` (the hand-maintained oracle), so the gate
 * and the runtime fail on skew in exactly the same way.
 */
import { checkAbi } from '../abi-contract.mjs';
import { bind, EXPECTED_ABI } from '../../generated/bindings.mjs';
import type { FlatExports } from '../../generated/bindings.d.mts';
import type { WasmSource } from '../../generated/api.js';
import { LoomError } from './errors.ts';

export interface InstantiateOptions {
  /** Defaults to the schema-pinned `EXPECTED_ABI`; a mismatch throws `AbiMismatch`. */
  expectedAbi?: number;
  /** Optional imports (the flat ABI needs none; kept for forward compatibility). */
  imports?: WebAssembly.Imports;
}

export interface Instantiated {
  instance: WebAssembly.Instance;
  /** The export set, validated against the schema-derived `EXPORTS`. */
  wasm: FlatExports;
}

/** Resolve any supported source to an instance (empty import object — the flat ABI needs none). */
async function instantiateRaw(
  source: WasmSource,
  imports: WebAssembly.Imports,
): Promise<WebAssembly.Instance> {
  if (source instanceof WebAssembly.Module) {
    return WebAssembly.instantiate(source, imports); // Module overload returns the Instance directly
  }
  let bytes: BufferSource;
  if (typeof source === 'string' || source instanceof URL) {
    const res = await fetch(source);
    if (!res.ok) {
      throw new LoomError('BadArg', `failed to fetch wasm: ${res.status} ${res.statusText}`);
    }
    bytes = await res.arrayBuffer();
  } else if (typeof Response !== 'undefined' && source instanceof Response) {
    if (!source.ok) throw new LoomError('BadArg', `failed to load wasm: ${source.status}`);
    bytes = await source.arrayBuffer();
  } else {
    bytes = source as BufferSource;
  }
  const { instance } = await WebAssembly.instantiate(bytes, imports);
  return instance;
}

/**
 * Instantiate the module and verify the contract.
 * @throws {LoomError} `AbiMismatch` on a version skew — before any other call.
 */
export async function instantiate(
  source: WasmSource,
  options: InstantiateOptions = {},
): Promise<Instantiated> {
  const instance = await instantiateRaw(source, options.imports ?? {});
  try {
    checkAbi(instance, options.expectedAbi ?? EXPECTED_ABI);
  } catch (err) {
    throw new LoomError('AbiMismatch', err instanceof Error ? err.message : String(err));
  }
  // `bind` validates the exact export set (schema-derived) — a missing export throws.
  const wasm = bind(instance) as FlatExports;
  return { instance, wasm };
}
