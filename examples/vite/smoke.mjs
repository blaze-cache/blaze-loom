/**
 * Vite example smoke — runs the **built bundle** end-to-end without a browser:
 * serves `dist/` on an ephemeral port, applies two minimal shims (`document`,
 * root-absolute `fetch`), imports the bundle, and asserts its round-trips.
 *
 * This is not a browser test — real DOM + Playwright coverage lands in 0.4.0.
 * It exists so `build.sh` proves the bundle actually executes: `?url` asset
 * emission, `createBlazeCache({ wasmUrl })`, the wasm fetch path, and the
 * Ref/view APIs working through them.
 *
 * Usage: `node smoke.mjs` (after `vite build`).
 */
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(fileURLToPath(new URL('.', import.meta.url)), 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = join(dist, pathname === '/' ? 'index.html' : pathname);
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

let exitCode = 0;
try {
  const assets = await readdir(join(dist, 'assets'));
  const bundle = assets.find((f) => f.startsWith('index-') && f.endsWith('.js'));
  if (!bundle) throw new Error('no built bundle in dist/assets — run `vite build` first');

  // The bundle only needs `document` (output node + Vite's modulepreload
  // polyfill) and a fetch that resolves the asset's root-absolute URL.
  const out = { textContent: '' };
  globalThis.document = {
    createElement: () => ({ relList: { supports: () => true } }), // skip the preload polyfill
    querySelector: () => out,
    querySelectorAll: () => [],
  };
  const rawFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => rawFetch(new URL(input, `http://127.0.0.1:${port}`), init);

  await import(join(dist, 'assets', bundle));

  const want = ['object by reference: true', 'bytes view: 1, 2, 3, 4'];
  const missing = want.filter((w) => !out.textContent.includes(w));
  if (missing.length > 0) {
    throw new Error(`bundle output missing: ${missing.join(', ')}\n${out.textContent}`);
  }
  console.log('example-vite smoke: PASS (wasmUrl fetch + object ref + bytes view)');
  console.log(out.textContent);
} catch (error) {
  console.error('example-vite smoke: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  server.close();
}
process.exit(exitCode);
