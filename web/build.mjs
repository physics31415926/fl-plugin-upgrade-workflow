// Commit the production bundles so Python-only/offline installations need no Node runtime.
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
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
  // Each plugin ships a standalone script, without access to the web bundle.
  const guide = await readFile(new URL('./react/workflow-guide.js', import.meta.url), 'utf8');
  for (const [path, indent] of [['dsh-plugin/client.js', '    '], ['codex-plugin/ui/workbench.html', '  ']]) {
    const file = new URL('../integrations/' + path, import.meta.url);
    const source = await readFile(file, 'utf8');
    const begin = indent + '// BEGIN generated workflow-guide.js';
    const end = indent + '// END generated workflow-guide.js';
    const start = source.indexOf(begin), finish = source.indexOf(end);
    if (start < 0 || finish < start) throw Error('Missing workflow guide markers in ' + path);
    const code = guide.replace(/^export function /gm, 'function ').trim().split(/\r?\n/).map(line => line && indent + line);
    const next = source.slice(0, start) + [begin, ...code, ''].join('\n') + source.slice(finish);
    if (next !== source) await writeFile(file, next);
  }
}
