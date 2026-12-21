#!/usr/bin/env node
/**
 * Browser matrix for the typed runtime (0.4.0 M6): Chromium, Firefox and WebKit
 * through Playwright, loading the built `dist/` over a tiny static server.
 *
 * Usage:
 *   sh scripts/build.sh && node js/browser/run.mjs
 *
 * Playwright is not a dependency of this package by design (zero installed deps).
 * The script uses `playwright` if it resolves, or the module at `PLAYWRIGHT_MODULE`
 * (a path to playwright's index.js) for local runs against another checkout.
 * With neither, it prints SKIP and exits 0; CI installs Playwright and runs it.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.ts': 'text/plain; charset=utf-8',
  '.d.ts': 'text/plain; charset=utf-8',
};

/** Load Playwright from the package or from an explicit path; null when absent. */
async function loadPlaywright() {
  const attempts = [];
  if (process.env.PLAYWRIGHT_MODULE) attempts.push(process.env.PLAYWRIGHT_MODULE);
  try {
    return await import('playwright');
  } catch {
    // fall through to the explicit path
  }
  for (const attempt of attempts) {
    try {
      const mod = await import(pathToFileURL(attempt).href);
      return mod.default ?? mod;
    } catch (error) {
      console.error(`browser: cannot load ${attempt}: ${error.message}`);
    }
  }
  return null;
}

const playwright = await loadPlaywright();
if (playwright === null) {
  console.log('browser: SKIP — playwright is not installed (CI installs it)');
  process.exit(0);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const target = normalize(join(root, decodeURIComponent(url.pathname)));
  if (!target.startsWith(root + sep)) {
    response.writeHead(403);
    response.end();
    return;
  }
  try {
    const body = await readFile(target);
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream',
    });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((done) => server.listen(0, done));
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

let failed = 0;
const engines = (process.env.BROWSERS ?? 'chromium,firefox,webkit')
  .split(',')
  .map((engine) => engine.trim())
  .filter(Boolean);
for (const name of engines) {
  const browser = await playwright[name].launch();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });

  await page.goto(`${origin}/js/browser/page.html`);
  await page.waitForFunction(() => window.__done !== undefined, null, { timeout: 30_000 });
  const results = await page.evaluate(() => window.__done);

  const failures = results.filter((line) => line.startsWith('FAIL'));
  console.log(`${name}: ${results.length - failures.length}/${results.length} checks`);
  for (const line of failures) console.log(`  ${line}`);
  for (const line of pageErrors) console.log(`  pageerror: ${line}`);
  if (failures.length > 0 || pageErrors.length > 0) failed += 1;

  await browser.close();
}

server.close();
if (failed > 0) {
  console.error(`browser: FAIL on ${failed} engine(s)`);
  process.exit(1);
}
console.log(`browser: PASS on ${engines.join(', ')}`);
