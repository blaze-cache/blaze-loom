# Documentation

Project-level documents for the independent `blaze-cache-wasm` crate. The root
[`CODE_OF_CONDUCT.md`](../CODE_OF_CONDUCT.md) governs all community participation.

## Index

| Category | Document | Version / date | Description |
|---|---|---|---|
| Plan | [Roadmap to adoption](plan/ADOPTION-ROADMAP.md) | 2026-11-24 | Full path from the 0.1.0 foundation to a published, drop-in engine for our projects: decisions, phases, parity, tests and rollback. |
| Plan | [v0.1.0 project plan](plan/0.1.0.md) | `0.1.0`, 2026-11-22 (tagged 2026-11-24) | Foundation scope, ABI decision, milestones, risks, acceptance criteria and the tagged release record. |
| Plan | [v0.2.0 project plan](plan/0.2.0.md) | `0.2.0`, 2026-11-24 (tagged 2026-11-25) | Phase 1: engine source, ADR queue, `loom-abi-v2`, flat cache exports and the 0.2.0 gate. |
| Plan | [v0.3.0 project plan](plan/0.3.0.md) | `0.3.0`, 2026-12-04 (tagged 2026-12-05) | Phase 2: D4/D5 ADRs, Loom generator, TypeScript runtime, npm package, gate + example. |
| Plan | [v0.4.0 project plan](plan/0.4.0.md) | `0.4.0`, 2026-12-07 | Phase 3: full runtime parity (55-row matrix), ABI extensions, browser matrix, perf gate and security review. |
| Decision | [ADR-0001: Wasm ↔ JS ABI strategy](decisions/0001-abi-strategy.md) | 2026-11-22 (v2 section 2026-11-24) | Flat raw ABI + schema generator, confirmed by M3; safety tradeoffs, view rule, and the 0.2.0 v2 pointer. |
| Decision | [ADR-0002: Engine source (D1)](decisions/0002-engine-source.md) | 2026-11-24 | Vendor a pinned `blaze-cache-core` snapshot behind `scripts/sync-core.sh`; extraction stays the target; never reimplement. |
| Decision | [ADR-0003: Value representation (D2)](decisions/0003-value-representation.md) | 2026-11-24 | `Ref = handle<u32>` + JS-owned `Map` for objects; `view<buffer>` kept for bytes; handle lifetime documented. |
| Decision | [ADR-0004: loom-abi-v2 (D3, D6, D7)](decisions/0004-abi-v2.md) | 2026-11-24 | New `blaze-v2.loom` (v1 frozen), truthful `Sieve`-only enum, 7-field superset `Stats`. |
| Decision | [ADR-0005: async `get` + runtime contract (D4)](decisions/0005-async-get.md) | 2026-12-04 (accepted for 0.3.0) | Async lowers to TS with `AbortSignal`; pins the `BlazeCache` surface, `LoomError` codes, handle lifetime and view discipline. |
| Decision | [ADR-0006: npm package (D5)](decisions/0006-npm-package.md) | 2026-12-04 (accepted for 0.3.0) | `@blaze-cache/wasm` published from this repo, ESM-only, version lockstep with the crate; dry-run gated. |
| Decision | [ADR-0007: Result and view encoding](decisions/0007-result-and-view-encoding.md) | 2026-12-07 (accepted for 0.4.0) | Out-buffer probe/write protocol, list record layout, `getBytes` copy policy, `ABI_VERSION` stays `1`. |
| Decision | [ADR-0008: Record shapes](decisions/0008-record-shapes.md) | 2026-12-07 (accepted for 0.4.0) | Id lifetime and access semantics, drop-event records, query filter/page records, `INDEXES_DISABLED = 6`. |
| Decision | [ADR-0009: Key type for query parity](decisions/0009-key-type.md) | 2026-12-21 (accepted for 0.4.0) | UTF-8 `String` keys at the ABI (`ABI_VERSION = 2`) so the engine's query index applies; binary keys are rejected. |
| Evidence | [Engine provenance](decisions/engine-provenance.md) | `bf0bf278`, 2026-11-24 | Pinned upstream commit, inlined manifest values, dependency pins and the sync procedure. |
| Evidence | [Adoption benchmarks](decisions/adoption-benchmarks.md) | 2026-12-21 | Flat runtime vs raw glue and vs the full core layer: measured, hot-path budgets not met yet. |
| Evidence | [M3 ABI spike report](decisions/m3-spike.md) | 2026-11-24 | Four-arm benchmarks: size, cold start, call cost and 1 KB set cost. |
| Schema | [`blaze.loom`](decisions/blaze.loom) | `loom-abi-v1` | Frozen 0.1.0 contract as tagged: linear `Cache`, opaque `Key`, view `Value`. |
| Schema | [`blaze-v2.loom`](decisions/blaze-v2.loom) | `loom-abi-v2` | 0.2.0 contract: config, value kinds, tags, 7-field stats, error codes, generation. |
| Contract | [`parity.md`](parity.md) | `0.4.0` inventory, 2026-12-07 | Every wasm method `cache.ts`/`wasm.ts` call (53 of 56 exports), its flat-ABI lowering, schema entry, test source and status. |
| Review | [`security-review.md`](security-review.md) | `0.4.0`, 2026-12-21 | Boundary-code and dependency review: zero wasm imports, hostile-pointer handling, handle reuse, key redaction, supply-chain items. |

## Conventions

- Name planning documents after the release they target (`plan/<version>.md`).
- Record the version and date in every document header.
- Keep this index updated in the same change that adds a document.
