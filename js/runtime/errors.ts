/**
 * Typed runtime errors (ADR-0005). Every non-`MISS` flat failure becomes a `LoomError`;
 * a silent `undefined` on an ABI error is forbidden. `MISS` is not an error — `get`/
 * `getSync`/`has`/`delete` surface it as `undefined`/`false` per the schema's `Option`/`bool`.
 */

/** The typed error surface the runtime promises (ADR-0005). */
export type LoomErrorCode =
  | 'AbiMismatch'
  | 'BadArg'
  | 'StaleView'
  | 'Closed'
  | 'Oom'
  | 'Aborted'
  | 'DanglingRef';

export class LoomError extends Error {
  readonly code: LoomErrorCode;

  constructor(code: LoomErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'LoomError';
    this.code = code;
  }
}

/** Flat wire codes: exports return `-code`, `OK` is `0` (schema `enum ErrorCode : i32`). */
const WIRE_CODES: Record<number, LoomErrorCode> = {
  1: 'BadArg', // MISS never reaches here — callers handle it first
  2: 'BadArg',
  3: 'StaleView',
  4: 'Closed',
  5: 'Oom',
};

/**
 * Throw the typed error for a negative flat return. `MISS` (-1) callers must handle
 * before calling this.
 * @param code negative flat return value
 * @param op  operation name, for an actionable message
 */
export function throwFlat(code: number, op: string): never {
  const mapped = WIRE_CODES[-code];
  throw new LoomError(mapped ?? 'BadArg', `${op} failed with wire code ${code}`);
}

/** Abort check used at every `await` boundary in `get()` (D4). */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LoomError('Aborted', 'operation aborted via AbortSignal');
}
