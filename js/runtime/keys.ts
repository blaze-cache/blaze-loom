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
 *
 * Keys are UTF-8 at the ABI (ADR-0009), so a string containing a lone surrogate is
 * rejected: `TextEncoder` would replace it with U+FFFD and the key identity would no
 * longer round-trip.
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
  const out = utf8.encode(key);
  if (utf8Decode.decode(out) !== key) {
    throw new LoomError('BadArg', 'key is not well-formed UTF-16 (lone surrogate)');
  }
  return out;
}

/** Decode bytes back to a string (the `loader` hook receives string keys). */
export function decodeKey(bytes: Uint8Array): string {
  return utf8Decode.decode(bytes);
}

/**
 * A stable map key for raw bytes (the per-key kind tracker, ADR-0005's kind split).
 *
 * Canonical UTF-8 decode, not a byte-to-code-unit loop: keys are UTF-8 (ADR-0009), so
 * `keyId(encodeKey(s)) === s` for every accepted string `s`, and a string key and the
 * equivalent `Uint8Array` key map to the same identity.
 */
export function keyId(bytes: Uint8Array): string {
  return utf8Decode.decode(bytes);
}
