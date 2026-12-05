# Example: plain Node (ESM)

The roadmap's greenfield path: `npm install @blaze-cache/wasm`, import the typed
API — no bundler, no plugin, no wasm-bindgen. This example runs against the
**packed tarball** of this repo, so it doubles as a package-contents check.

## Run it

From the repo root:

```sh
sh examples/node/run.sh
```

`run.sh` packs the repo (`npm pack`), installs the tarball into this directory,
and runs `main.mjs`. (The gate runs this script automatically.)

## What it shows

- `createBlazeCache({ source })` — the ADR-0005 factory. Node consumers pass the
  wasm **bytes** (`wasmUrl` is for browsers/bundlers — see [`../vite`](../vite)).
- an object round-tripped **by reference** (`Ref` handles, never a structured clone),
- bytes round-tripped as a **live view** over the arena,
- a miss returning `undefined` (the schema's `Option<Value>`),
- a **forced `memory.grow`** — the view rebuilds on the fresh buffer without
  raising `StaleView` and without losing data.

## In your own project

```sh
npm install @blaze-cache/wasm
```

```js
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createBlazeCache } from '@blaze-cache/wasm';

// The .wasm ships inside the package; resolve it through the `exports` subpath.
const require = createRequire(import.meta.url);
const wasmPath = require.resolve('@blaze-cache/wasm/blaze_cache_wasm.wasm');
const cache = await createBlazeCache({ source: await readFile(wasmPath) });
```
