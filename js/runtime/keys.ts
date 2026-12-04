/**
 * Key encoding (roadmap Phase 2 task 3): an ASCII fast path and a UTF-8 fallback.
 * Keys are opaque bytes to wasm — no encoding happens on the hot path inside the module.
 */
import type { KeyInput } from '../../generated/api.js';
import { LoomError } from './errors.ts';

const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();

/**
 * Encode a key to bytes. Strings take the ASCII fast path (charCodeAt scan + direct
 * write); anything non-ASCII falls back to `TextEncoder`. `Uint8Array` keys pass through.
 */
export function encodeKey(key: KeyInput): Uint8Array {
  if (key instanceof Uint8Array) return key;
  if (typeof key !== 'string') {
    throw new LoomError('BadArg', 'key must be a string or Uint8Array');
  }
  let ascii = true;
  for (let i = 0; i < key.length; i++) {
    if (key.charCodeAt(i) > 127) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    const out = new Uint8Array(key.length);
    for (let i = 0; i < key.length; i++) out[i] = key.charCodeAt(i);
    return out;
  }
  return utf8.encode(key);
}

/** Decode bytes back to a string (the `loader` hook receives string keys). */
export function decodeKey(bytes: Uint8Array): string {
  return utf8Decode.decode(bytes);
}

/**
 * A stable map key for raw bytes (the per-key kind tracker, ADR-0005's kind split).
 * Binary string via `String.fromCharCode` — correct for every byte value.
 */
export function keyId(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}
