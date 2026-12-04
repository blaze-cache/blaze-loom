/**
 * `view<buffer>` decoder (ADR-0001's view rule, enforced at runtime per ADR-0005).
 *
 * A `get_sync` result lands in the wasm **scratch arena**, whose region is recycled by the
 * next `__blaze_arena_alloc`. The runtime therefore tracks live views and materializes
 * (copies) them *before* its own next allocation — which is what keeps a view valid across
 * non-mutating ops (`has`, `stats`, another cache's `open`) exactly as the schema promises
 * ("valid until the next mutation or memory.grow").
 *
 * On access the view checks, in order:
 *   1. generation — any mutation (set/delete/close of this cache) ⇒ `StaleView`;
 *   2. materialized copy — returned as-is (JS-owned, detached from wasm memory);
 *   3. buffer identity — `memory.grow` swaps `memory.buffer`; the pointer stays valid
 *      (linear memory grow never moves bytes), so the `Uint8Array is rebuilt, not thrown.
 */
import { LoomError } from './errors.ts';

export class BlazeBytesView {
  private readonly memory: WebAssembly.Memory;
  private readonly generation: () => bigint;
  private readonly ptr: number;
  private readonly len: number;
  private readonly capturedGen: bigint;
  private capturedBuf: ArrayBuffer;
  /** Set by `materialize()` — a JS-owned copy that no wasm operation can invalidate. */
  private copy: Uint8Array | null = null;

  constructor(memory: WebAssembly.Memory, generation: () => bigint, ptr: number, len: number) {
    this.memory = memory;
    this.generation = generation;
    this.ptr = ptr;
    this.len = len;
    this.capturedGen = generation();
    this.capturedBuf = memory.buffer;
  }

  get byteLength(): number {
    return this.len;
  }

  /** Zero-copy access, valid per the rules above. Throws `StaleView` after a mutation. */
  get bytes(): Uint8Array {
    if (this.generation() !== this.capturedGen) {
      throw new LoomError('StaleView', 'value mutated since the view was taken');
    }
    if (this.copy !== null) return this.copy;
    const buf = this.memory.buffer;
    if (buf !== this.capturedBuf) {
      // memory.grow: same pointer, new buffer — rebuild instead of reading a detached view.
      this.capturedBuf = buf;
    }
    return new Uint8Array(buf, this.ptr, this.len);
  }

  /**
   * A detached copy. Returns the materialized snapshot when one exists (JS-owned data no
   * wasm operation can invalidate); otherwise enforces the view rules like `bytes` and
   * copies while the view is still valid.
   */
  slice(): Uint8Array {
    if (this.copy !== null) return this.copy.slice();
    return Uint8Array.prototype.slice.call(this.bytes);
  }

  /**
   * Copy out of the arena before the runtime's next allocation recycles it.
   * Called by the runtime (not by users); idempotent.
   */
  materialize(): void {
    if (this.copy !== null) return;
    this.copy = Uint8Array.prototype.slice.call(
      new Uint8Array(this.memory.buffer, this.ptr, this.len),
    );
  }
}
