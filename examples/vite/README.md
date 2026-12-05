# Example: Vite (browser)

The roadmap's greenfield snippet in a browser: `createBlazeCache({ wasmUrl })`.
Vite resolves the package's `exports` subpath and serves the `.wasm` as an
asset — no wasm-bindgen, no bundler plugin.

```js
import wasmUrl from '@blaze-cache/wasm/blaze_cache_wasm.wasm?url';
import { createBlazeCache } from '@blaze-cache/wasm';

const cache = await createBlazeCache({ wasmUrl });
```

## Run it

From the repo root:

```sh
sh examples/vite/build.sh   # pack + install the tarball + `vite build`
```

Or interactively (after one `sh examples/vite/build.sh` to install):

```sh
cd examples/vite
npm run dev       # dev server
npm run preview   # serve the production build
```

## Scope

The gate runs only [`../node`](../node); this example is exercised at release.
`build.sh` does `vite build` **and** runs `smoke.mjs`, which executes the built
bundle against a served `dist/` (the `?url` asset, the `wasmUrl` fetch path and
the round-trips) — a bundle-execution check, not a browser test. Real DOM +
Playwright coverage lands in 0.4.0. The `?url` import makes Vite hand
`createBlazeCache` a fetchable URL, which is exactly the `wasmUrl` half of
`WasmSource`; Node consumers pass bytes instead, as the plain-Node example
shows.
