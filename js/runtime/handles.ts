/**
 * `Ref` handle store (ADR-0003 completed, ADR-0005): wasm stores an opaque `u32`; the
 * object lives here. Handles are monotonic and never reused while wasm may hold them.
 *
 * Lifetime: every object is registered with a `FinalizationRegistry`, so a GC'd object
 * reclaims its handle automatically; a later `get` through that handle raises
 * `DanglingRef` (never a fabricated value). `close()` clears the map deterministically —
 * tests assert that path and never depend on GC timing.
 */
import { LoomError } from './errors.ts';

export class RefStore {
  private readonly map = new Map<number, unknown>();
  private readonly registry: FinalizationRegistry<number> | null;
  private next = 1;

  constructor() {
    // FinalizationRegistry is optional per spec environments; without it, `close()` and
    // overwrite are still deterministic — only automatic GC reclaim is unavailable.
    this.registry =
      typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<number>((handle) => {
            this.map.delete(handle);
          })
        : null;
  }

  /** Allocate a handle for `value` and remember it. Monotonic from 1; `0` is never issued. */
  alloc(value: unknown): number {
    if (this.next > 0xffff_ffff) {
      throw new LoomError('Oom', 'Ref handle space exhausted (u32)');
    }
    const handle = this.next++;
    this.map.set(handle, value);
    if (this.registry !== null && typeof value === 'object' && value !== null) {
      this.registry.register(value, handle);
    }
    return handle;
  }

  /** Resolve a handle; a reclaimed/unknown handle is `DanglingRef`, never `undefined`. */
  get(handle: number): unknown {
    if (!this.map.has(handle)) {
      throw new LoomError('DanglingRef', `Ref handle ${handle} was reclaimed (object GC'd)`);
    }
    return this.map.get(handle);
  }

  /**
   * Resolve a handle without throwing. Drop events carry handles whose runtime record may
   * already be gone (a miss/delete released it), so they must degrade to `undefined`.
   */
  tryGet(handle: number): unknown {
    return this.map.get(handle);
  }

  /** Release a handle whose `set` failed (the engine never stored it). */
  release(handle: number): void {
    this.map.delete(handle);
  }

  /** Drop everything (`close()`): later lookups are `DanglingRef`, GC callbacks no-op. */
  clear(): void {
    this.map.clear();
  }

  /** Test/leak-check hook: how many objects are currently tracked. */
  get size(): number {
    return this.map.size;
  }
}
