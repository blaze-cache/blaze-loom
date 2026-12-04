/** Types for the hand-maintained ABI oracle (see abi-contract.mjs). */

/** Expected value of `ABI_VERSION` — the Rust constant is pinned to the same number. */
export declare const LOOM_ABI_EXPECTED: number;

/** The exact export surface `loom-abi-v2` pins. */
export declare const EXPECTED_EXPORTS: string[];

/**
 * Check the module's exported ABI version against `expected`, failing loudly on skew.
 * @throws {Error} on a missing export or a version mismatch
 * @returns the host's ABI version
 */
export declare function checkAbi(instance: WebAssembly.Instance, expected: number): number;
