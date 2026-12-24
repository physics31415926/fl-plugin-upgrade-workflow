const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createRequire } = require('node:module');
const web = path.resolve(__dirname, '../web');
const deps = createRequire(path.join(web, 'package.json'));
const { JSDOM, VirtualConsole } = deps('jsdom');
const bundle = deps('esbuild').buildSync({
  entryPoints: [path.join(web, 'react/sessions.jsx')],
  bundle: true,
  write: false,
  format: 'iife',
  define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text;
const id = 'a'.repeat(32),
  sessionPath = '/api/flagscale-sessions/' + id;
const wait = async (test) => {
  for (let i = 0; i < 100; i++) {
    const value = test();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('timed out: ' + test);
};
function page(t, url, api) {
  const errors = [],
    virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(fs.readFileSync(path.join(web, 'templates/sessions.html'), 'utf8'), {
    url: 'http://localhost/sessions' + url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const w = dom.window,
    doc = w.document,
    calls = [];
  t.after(() => {
    w.close();
    assert.deepEqual(errors, []);
  });
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  w.fetch = async (path, opts = {}) => {
    const call = {
      url: new URL(path, w.location),
      method: opts.method || 'GET',
      body: opts.body && JSON.parse(opts.body),
    };
    calls.push(call);
    const data = await api(call);
    return { ok: true, status: 200, json: async () => data };
  };
  w.eval(bundle);
  return {
    w,
    doc,
    calls,
    $: (s) => doc.querySelector(s),
    btn: (s) => [...doc.querySelectorAll('button')].find((b) => b.textContent === s),
    input(el, value) {
      const proto =
        el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new w.Event('input', { bubbles: true }));
    },
    select(el, value) {
      el.value = value;
      el.dispatchEvent(new w.Event('change', { bubbles: true }));
    },
  };
}
test('conversation deep link polls only the scoped session; archived history cannot send or delete', async (t) => {
  const row = {
    id,
    title: 'Readonly',
    archived: true,
    can_delete: false,
    can_send: true,
    status: 'idle',
    messages: [{ role: 'assistant', text: '<b>history</b>' }],
  };
  const p = page(t, `?project=p&session=${id}`, (call) => {
    assert.equal(call.url.pathname, sessionPath);
    assert.equal(call.url.searchParams.get('project'), 'p');
    return row;
  });
  await wait(() => p.doc.querySelector('h2')?.textContent === 'Readonly');
  assert.equal(p.$('#fs-text'), null);
  assert.equal(p.btn('删除').disabled, true);
  assert.equal(p.$('#fs-history p').textContent, '<b>history</b>');
  assert.equal(p.$('#fs-history b'), null);
  assert.equal(p.calls.length, 1);
});
test('send uses trimmed scoped payload, clears successful input and exposes interrupt only while running', async (t) => {
  let row = {
    id,
    title: 'Chat',
    can_send: true,
    can_archive: true,
    can_delete: true,
    status: 'waiting_input',
    messages: [],
  };
  const p = page(t, `?project=p&session=${id}`, (call) => {
    if (call.method === 'POST') {
      assert.equal(call.url.pathname, sessionPath + '/message');
      assert.equal(call.url.search, '?project=p');
      assert.deepEqual(call.body, { text: 'hello' });
      row = { ...row, can_send: false, status: 'running', messages: [{ role: 'user', text: 'hello' }] };
    }
    return row;
  });
  await wait(() => p.$('#fs-text') && !p.$('#fs-text').disabled);
  assert.equal(p.btn('停止'), undefined);
  p.input(p.$('#fs-text'), ' hello ');
  await wait(() => !p.$('#fs-send').disabled);
  p.$('#fs-send').click();
  await wait(() => p.btn('停止'));
  assert.equal(p.$('#fs-text').value, '');
  assert.equal(p.$('#fs-send').disabled, true);
  assert.equal(p.$('#fs-history p').textContent, 'hello');
});
test('workflow approvals require an explicitly entered scope; subsequent refresh does not repeat approval', async (t) => {
  let approved = false;
  const p = page(t, '?project=p#tab-workflow', (call) => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname, '/api/workflow-control');
      assert.equal(call.url.search, '?project=p');
      assert.deepEqual(call.body, {
        op: 'confirm',
        run_id: '123',
        confirmed: true,
        scope: 'mock local model only',
      });
      approved = true;
      return {};
    }
    return {
      harness_online: true,
      runs: [
        {
          project_id: 'p',
          executor: 'harness',
          run_id: '123',
          label: 'Mock',
          status: approved ? 'running' : 'waiting_approval',
          steps: ['新版本支持模型测试'],
        },
      ],
    };
  });
  (await wait(() => p.$('.run-toggle'))).click();
  (await wait(() => p.btn('确认范围并继续'))).click();
  await wait(() => p.doc.body.textContent.includes('请填写模型和测试范围'));
  assert.equal(approved, false);
  p.input(p.$('#scope-draft'), 'mock local model only');
  await wait(() => p.$('#scope-draft').value === 'mock local model only');
  p.btn('确认范围并继续').click();
  await wait(() => approved && !p.$('#scope-draft'));
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1);
});
test('workflow creation validates backend, keeps dry-run local, and does not allocate an unselected machine', async (t) => {
  const p = page(t, '?project=p#tab-new-workflow', (call) => {
    const result = {
      '/api/capabilities': {},
      '/api/workflow-runs': { runs: [], plans: {} },
      '/api/projects': {
        projects: [{ id: 'p', label: 'Project', engine: true, status: { branch: 'main' } }],
      },
      '/api/branches': { branches: ['main'] },
      '/api/upstream-tags': { tags: ['v1'] },
      '/api/branch-status': {
        branch: 'main',
        head: '123456789012345',
        upstream_version: 'v1',
        backends: ['ascend'],
      },
      '/api/task-options': {
        backends: ['cuda', 'ascend'],
        machine_profiles: [
          { id: 'busy', label: 'Not usable', backend: 'ascend', role: 'compute', configuration_error: 'invalid' },
          { id: 'gpu', label: 'GPU A', backend: 'cuda', role: 'compute', has_workspace: true, stale: true },
        ],
      },
      '/api/workflow-control': {},
    };
    return result[call.url.pathname];
  });
  await wait(() => p.$('#nwf-head')?.value === '123456789012');
  assert.equal(p.$('#nwf-backend').value, 'cuda');
  assert.match(p.$('#nwf-backend').selectedOptions[0].textContent, /NVIDIA CUDA/);
  const gpu = await wait(() => p.$('#nwf-machine option[value="gpu"]'));
  assert.equal(gpu.disabled, false);
  assert.equal(gpu.textContent, 'GPU A · 缓存已过期');
  p.select(p.$('#nwf-machine'), 'gpu');
  p.select(p.$('#nwf-backend'), 'ascend');
  assert.equal(p.$('#nwf-machine').value, '');
  assert.equal(p.$('#nwf-backend').value, 'ascend');
  p.select(p.$('#nwf-wf-type'), 'backend_adapt');
  p.$('#nwf-dryrun').click();
  p.$('#nwf-submit').click();
  await wait(() => p.doc.body.textContent.includes('单后端适配需要选择一个目标后端。'));
  p.select(p.$('#nwf-backend'), 'ascend');
  await wait(() => p.$('#nwf-machine option[value="busy"]')?.disabled);
  p.select(p.$('#nwf-wf-type'), 'version_upgrade');
  assert.equal(p.$('#nwf-backend').value, 'cuda');
  p.select(p.$('#nwf-wf-type'), 'backend_adapt');
  p.select(p.$('#nwf-backend'), 'ascend');
  p.$('#nwf-submit').click();
  await wait(() => p.doc.body.textContent.includes('表单检查通过'));
  assert.equal(
    p.calls.some((c) => c.method === 'POST'),
    false,
  );
  p.$('#nwf-dryrun').click();
  p.$('#nwf-submit').click();
  const sent = await wait(() => p.calls.find((c) => c.method === 'POST'));
  assert.equal(sent.url.pathname, '/api/workflow-control');
  assert.equal(sent.url.search, '?project=p');
  assert.equal(sent.body.machine, '');
  assert.equal(sent.body.kind, 'backend_adapt');
  assert.equal(sent.body.backend, 'ascend');
  assert.equal(sent.body.head, '123456789012');
  assert.match(sent.body.request_id, /^[a-f0-9]{32}$/);
  const snapshots = p.calls.filter((c) => c.url.pathname === '/api/task-options');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].url.search, '?project=p');
  assert.ok(!p.calls.some((c) => ['/api/codex-sessions', '/api/devices'].includes(c.url.pathname)));
});
test('unavailable device cache leaves the machine optional without starting discovery', async (t) => {
  const p = page(t, '?project=p#tab-new-workflow', (call) => {
    if (call.url.pathname === '/api/task-options') throw Error('cache unavailable');
    if (call.url.pathname === '/api/projects') return { projects: [{ id: 'p', engine: true }] };
    if (call.url.pathname === '/api/branches') return { branches: ['main'] };
    return {};
  });
  await wait(() => p.$('#nwf-machine')?.textContent.includes('设备缓存读取失败'));
  assert.equal(p.$('#nwf-machine').disabled, true);
  p.$('#nwf-submit').click();
  const sent = await wait(() => p.calls.find((c) => c.method === 'POST'));
  assert.equal(sent.body.backend, 'cuda');
  assert.equal(sent.body.machine, '');
  assert.ok(!p.calls.some((c) => ['/api/codex-sessions', '/api/devices'].includes(c.url.pathname)));
});
test('settings never try an existing credential against an edited service address', async (t) => {
  const p = page(t, `?session=${id}&project=p`, (call) =>
    call.url.pathname === '/api/agent-settings'
      ? {
          settings: { configured: true, base_url: 'https://one.test/', model: 'one', llm_provider: 'openai' },
        }
      : { id, can_send: false, messages: [] },
  );
  (await wait(() => p.$('#fs-settings-open'))).click();
  await wait(() => p.$('#fs-url')?.value === 'https://one.test/');
  p.input(p.$('#fs-url'), 'https://two.test/');
  p.btn('验证并保存').click();
  await wait(() => p.doc.body.textContent.includes('请为该服务填写 API Key。'));
  p.$('#fs-model').click();
  await wait(() => p.doc.body.textContent.includes('请先为此服务填写 API Key'));
  assert.equal(
    p.calls.some((c) => c.method === 'POST'),
    false,
  );
});

test('restoring a filtered archived session only posts restore, never a message or launch', async (t) => {
  let archived = true;
  const p = page(t, '#tab-flagscale', (call) => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname, sessionPath + '/restore');
      assert.equal(call.url.search, '?project=p');
      assert.deepEqual(call.body, {});
      archived = false;
      return {};
    }
    return {
      sessions: [{ id, project_id: 'p', title: 'Historic', archived, can_archive: true, branch: 'main' }],
    };
  });
  (await wait(() => p.btn('已归档 · 1'))).click();
  await wait(() => p.$('.fs-entry'));
  p.input(p.$('#fs-search'), 'no match');
  await wait(() => !p.$('.fs-entry'));
  p.input(p.$('#fs-search'), 'historic');
  (await wait(() => p.btn('恢复'))).click();
  await wait(() => !archived && !p.$('.fs-entry'));
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1);
});

test('FlagScale creation sends edited prompt and local-only profile, without Harness create', async (t) => {
  const p = page(t, '?project=p#tab-new-workflow', (call) => {
    const fixtures = {
      '/api/capabilities': {},
      '/api/workflow-runs': { runs: [] },
      '/api/projects': { projects: [{ id: 'p', engine: true }] },
      '/api/branches': { branch: 'main', branches: ['main'] },
      '/api/branch-status': { branch: 'main', upstream_version: 'v1' },
      '/api/task-options': { backends: ['cuda'], machine_profiles: [] },
      '/api/upstream-tags': { tags: [] },
      '/api/agent-settings': { model: 'default' },
      '/api/workflow-preview': { prompt: 'Generated preview' },
      '/api/codex-sessions': {},
    };
    return fixtures[call.url.pathname];
  });
  await wait(() => p.$('#nwf-upstream')?.value === 'v1');
  assert.match(p.$('#nwf-machine').textContent, /设备缓存中没有此后端的机器/);
  p.select(p.$('#nwf-executor'), 'flagscale');
  await wait(() => p.$('#nwf-goal').value === 'Generated preview');
  assert.equal(p.calls.find((c) => c.url.pathname === '/api/workflow-preview').url.searchParams.get('backend'), 'cuda');
  p.input(p.$('#nwf-goal'), 'Local validation only');
  p.input(p.$('#nwf-upstream'), 'v2');
  await wait(() =>
    p.calls.some(
      (c) => c.url.pathname === '/api/workflow-preview' && c.url.searchParams.get('upstream') === 'v2',
    ),
  );
  assert.equal(p.$('#nwf-goal').value, 'Local validation only');
  p.$('#nwf-submit').click();
  const sent = await wait(() => p.calls.find((c) => c.method === 'POST'));
  assert.equal(sent.url.pathname, '/api/codex-sessions');
  assert.equal(sent.url.search, '?project=p');
  assert.deepEqual(
    { ...sent.body.workflow, request_id: 'test' },
    { request_id: 'test', kind: 'version_upgrade', backend: 'cuda', upstream: 'v2', head: '' },
  );
  assert.deepEqual(
    { ...sent.body, workflow: null },
    {
      provider: 'flagscale',
      profile_id: '',
      branch: 'main',
      goal: 'Local validation only',
      session_model: '',
      start: true,
      workflow: null,
    },
  );
});
