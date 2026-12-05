#!/usr/bin/env node
/**
 * `npm pack --dry-run` content check (ADR-0006 file map; M4/M5 exit condition).
 *
 * Asserts an **allowlist**, not a denylist: every packed path must be the manifest,
 * the license/readme, or live under `dist/` — and the contract's required set
 * (engine, flat bindings, entry types, LICENSE, README) must all be present. A leak
 * (`src/`, `docs/`, `spike/`, `tools/`, tests, CI config…) or a missing required file
 * fails loudly here rather than shipping a broken package.
 *
 * Runs against `npm pack --dry-run` only — no tarball is written, nothing is uploaded.
 */
import { execFileSync } from 'node:child_process';

/** The ADR-0006 contract's required contents — all must be packed. */
const REQUIRED = [
  'package.json',
  'LICENSE',
  'README.md',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/blaze_cache_wasm.wasm',
  'dist/generated/bindings.mjs',
  'dist/generated/bindings.d.mts',
  'dist/generated/api.d.ts',
  'dist/js/abi-contract.mjs',
];

/** Everything allowed to ship: the manifest, the legal text, and `dist/**`. */
const ALLOWED = /^(package\.json|LICENSE|README\.md|dist\/.+)/;

const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
});
// npm may interleave notices on stdout in some versions — slice out the JSON array.
const json = out.slice(out.indexOf('['), out.lastIndexOf(']') + 1);
const [report] = JSON.parse(json);
const paths = report.files.map((f) => f.path);

const missing = REQUIRED.filter((r) => !paths.includes(r));
const leaks = paths.filter((p) => !ALLOWED.test(p));

if (missing.length > 0 || leaks.length > 0) {
  for (const m of missing) console.error(`check-pack: MISSING required file: ${m}`);
  for (const l of leaks) console.error(`check-pack: LEAKED path (not in ADR-0006 file map): ${l}`);
  console.error(`check-pack: FAILED (${paths.length} packed files)`);
  process.exit(1);
}

console.log(
  `check-pack: OK — ${paths.length} packed files, all ${REQUIRED.length} required present, ` +
    'no paths outside dist/ + LICENSE + README',
);
