// Commit the production bundles so Python-only/offline installations need no Node runtime.
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const pages = ['access', 'access_shares', 'devices', 'overview', 'project', 'runs', 'sessions', 'tasks', 'workflow'];
const license = await readFile(new URL('./node_modules/react/LICENSE', import.meta.url), 'utf8');
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: pages.map(page => `react/${page}.jsx`),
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
