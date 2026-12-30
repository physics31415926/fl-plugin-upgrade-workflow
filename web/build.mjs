// Commit the production bundles so Python-only/offline installations need no Node runtime.
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const pages = ['access', 'access_shares', 'devices', 'overview', 'project', 'public_workflow', 'runs', 'sessions', 'tasks', 'workflow'];
const targets = process.argv.length > 2 ? process.argv.slice(2) : pages;
if (targets.some(page => !pages.includes(page))) throw Error('Unknown page build target');
const license = await readFile(new URL('./node_modules/react/LICENSE', import.meta.url), 'utf8');
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: targets.map(page => `react/${page}.jsx`),
  outdir: 'assets/react',
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'eof',
  banner: { js: `/*! React, React DOM and Scheduler\n${license.trim().replaceAll('\r\n', '\n')}\n*/` },
  charset: 'utf8',
});

if (process.argv.length === 2) {
  const { syncCodexTopbar } = await import('./sync-codex-topbar.mjs');
  await syncCodexTopbar();
}
