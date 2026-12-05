# Examples

Greenfield consumers of `@blaze-cache/wasm`, both installing the **packed
tarball** of this repo (never workspace links):

| Example | Environment | Entry | Verified by |
|---|---|---|---|
| [`node/`](node/) | plain Node ESM — no bundler | `createBlazeCache({ source })` + forced `memory.grow` | the gate (`scripts/pre-publish.sh`) |
| [`vite/`](vite/) | browser via Vite | `createBlazeCache({ wasmUrl })` | release (`build.sh` → `vite build`; Playwright in 0.4.0) |

Both round-trip an object **by reference** and bytes as a **live view** — the
Phase 2 exit criteria from the [roadmap](../docs/plan/ADOPTION-ROADMAP.md).

```sh
sh examples/node/run.sh     # pack + install + run
sh examples/vite/build.sh   # pack + install + vite build
```
