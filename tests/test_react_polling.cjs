const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { createRequire } = require('node:module');
const { dashboard, deferred, until } = require('./dashboard_fixture.cjs');

const web = path.resolve(__dirname, '../web');
const frontend = createRequire(path.join(web, 'package.json'));
const { JSDOM } = frontend('jsdom');
const bundle = frontend('esbuild').buildSync({
  stdin: { resolveDir: web, loader: 'jsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { usePolling, RefreshTime } from './react/polling';
    function Probe() {
      const resource = usePolling('/example', 3000, window.load);
      window.reload = resource.reload;
      window.renders.push(resource.data);
      return <><output>{resource.error || resource.data?.runs[1].status}</output>
        <time><RefreshTime store={resource.updated} /></time></>;
    }
    createRoot(document.body).render(<Probe />);
  ` },
  bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text;

test('identical polls refresh only the clock, updates share rows, late responses are ignored', async t => {
  const { window: w } = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => w.close());
  const data = { runs: [{ id: 1 }, { id: 2, status: 'running' }] };
  let response = () => structuredClone(data), tick = 0;
  w.renders = [];
  w.load = () => response();
  w.Date.prototype.toLocaleTimeString = () => String(++tick);
  w.eval(bundle);
  const status = () => w.document.querySelector('output')?.textContent;
  await until(() => status() === 'running');
  const count = w.renders.length, first = w.renders.at(-1);
  await w.reload();
  await until(() => w.document.querySelector('time').textContent === '2');
  assert.equal(w.renders.length, count);
  const slow = deferred();
  response = () => slow.promise;
  const late = w.reload();
  data.runs[1].status = 'passed';
  response = () => structuredClone(data);
  await w.reload();
  await until(() => status() === 'passed');
  assert.equal(w.renders.at(-1).runs[0], first.runs[0]);
  assert.equal(first.runs[1].status, 'running');
  slow.resolve(first);
  await late;
  assert.equal(tick, 3);
  assert.equal(status(), 'passed');
  response = () => { throw Error('offline'); };
  await w.reload();
  await until(() => status() === 'offline');
  response = () => structuredClone(data);
  await w.reload();
  await until(() => status() === 'passed');
});

test('shared React topbar opens settings and requires separate update and restart confirmations', async t => {
  const operations = [];
  const ui = dashboard(t, 'vllm', { routes: {
    'agent-settings': () => ({ settings: { configured: true, model: 'fixture-model' } }),
    'code-version': () => ({ pid: 1 }),
    'dashboard-update': (url, opts) => {
      const body = JSON.parse(opts.body);
      operations.push(body);
      return body.install ? { installed: true } : {
        current: '1.0.0', latest: '1.1.0', available: true, url: 'https://example.test/release',
      };
    },
    restart: () => { operations.push('restart'); return { pid: 1 }; },
  } });
  (await until(() => ui.$('#fs-settings-open'))).click();
  await until(() => ui.$('#fs-model')?.textContent === 'fixture-model');
  ui.$('#fs-settings .fs-head button').click();
  await until(() => !ui.$('#fs-settings'));
  ui.$('#check-update').click();
  await until(() => ui.$('#update-info button')?.textContent === '更新网页版');
  assert.equal(ui.$('#update-info a').href, 'https://example.test/release');
  ui.window.confirm = () => false;
  ui.$('#update-info button').click();
  assert.deepEqual(operations, [{}]);
  ui.window.confirm = () => true;
  ui.$('#update-info button').click();
  await until(() => ui.$('#update-info button')?.textContent === '重启看板');
  assert.deepEqual(operations, [{}, { install: '1.1.0' }]);
  ui.window.confirm = () => false;
  ui.$('#update-info button').click();
  assert.equal(operations.length, 2);
  ui.window.confirm = () => true;
  ui.$('#update-info button').click();
  await until(() => ui.$('#update-info').textContent.includes('正在重启'));
  assert.equal(operations[2], 'restart');
  assert.equal(ui.$('#check-update').disabled, true);
});
