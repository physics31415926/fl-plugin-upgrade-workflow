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
function page(t, url, api, { polls } = {}) {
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
  if (polls) w.setInterval = (fn, interval) => { polls.set(interval, fn); return 1; };
  w.fetch = async (path, opts = {}) => {
    const call = {
      url: new URL(path, w.location),
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body && JSON.parse(opts.body),
    };
    calls.push(call);
    const data = await api(call);
    // A later server-side mutation must not modify an already delivered snapshot.
    return { ok: true, status: 200, json: async () => structuredClone(data) };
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
    prompt: 'Archived assembled prompt',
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
  assert.equal(p.$('#fs-prompt summary').textContent, '我们组装的 Prompt');
  assert.equal(p.$('#fs-prompt pre').textContent, 'Archived assembled prompt');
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
test('a running FlagScale turn accepts a steering message without stopping', async (t) => {
  let row = {
    id,
    title: 'Steer',
    can_send: false,
    can_steer: true,
    can_archive: false,
    can_delete: false,
    status: 'running',
    messages: [{ role: 'user', text: 'run' }],
  };
  const p = page(t, `?project=p&session=${id}`, (call) => {
    if (call.method === 'POST') {
      assert.equal(call.url.pathname, sessionPath + '/message');
      assert.equal(call.url.search, '?project=p');
      assert.deepEqual(call.body, { text: 'change plan' });
      row = { ...row, can_steer: false, messages: [...row.messages, { role: 'user', text: 'change plan' }] };
    }
    return row;
  });
  await wait(() => p.$('#fs-text') && !p.$('#fs-text').disabled);
  assert.match(p.$('#fs-text').placeholder, /下一轮模型调用前/);
  assert.equal(p.btn('停止') !== undefined, true);
  p.input(p.$('#fs-text'), ' change plan ');
  await wait(() => !p.$('#fs-send').disabled);
  p.$('#fs-send').click();
  await wait(() => p.calls.some((c) => c.method === 'POST'));
  await wait(() => p.$('#fs-text').value === '');
  assert.equal(p.$('#fs-send').disabled, true);
  await wait(() => p.doc.querySelectorAll('#fs-history .fs-message').length === 2);
});
test('a running turn shows what the agent is doing, and a stale heartbeat stops claiming progress', async (t) => {
  let row = {
    id,
    title: 'Live',
    can_send: false,
    can_archive: false,
    can_delete: false,
    status: 'running',
    activity: '调用工具：Shell',
    messages: [{ role: 'user', text: 'run' }],
    live: { phase: 'thinking', iteration: 2, names: [], age_sec: 1, elapsed_sec: 5 },
  };
  const polls = new Map();
  const p = page(t, `?project=p&session=${id}`, () => row, { polls });
  const live = await wait(() => p.$('#fs-live'));
  // The persisted activity hint steps aside while live state is available.
  assert.equal(p.$('#fs-activity'), null);
  assert.equal(live.getAttribute('role'), 'status');
  assert.match(live.textContent, /模型正在思考/);
  assert.match(live.textContent, /第 2 轮/);
  // Running time comes from elapsed_sec, so heartbeats do not reset it.
  assert.match(live.textContent, /已运行 5 秒/);
  assert.equal(live.className.includes('stale'), false);
  assert.equal(p.$('#fs-live .fs-dot') !== null, true);
  // The message log is not confused with the live row.
  assert.equal(p.doc.querySelectorAll('#fs-history .fs-message:not(.live)').length, 1);

  row = { ...row, live: { phase: 'tools', iteration: 2, names: ['Shell', 'Read'], age_sec: 2, elapsed_sec: 8 } };
  await polls.get(1000)();
  await wait(() => p.$('#fs-live')?.textContent.includes('Shell · Read'));
  assert.match(p.$('#fs-live').textContent, /正在调用工具/);
  assert.match(p.$('#fs-live').textContent, /已运行 8 秒/);

  row = { ...row, live: { phase: 'tools', iteration: 2, names: ['Shell'], age_sec: 42, elapsed_sec: 10 } };
  await polls.get(1000)();
  await wait(() => p.$('#fs-live')?.className.includes('stale'));
  assert.match(p.$('#fs-live').textContent, /已 42 秒 无新进展/);

  // Ending the turn removes the live row and restores the persisted hint.
  row = { ...row, status: 'waiting_input', can_send: true, live: undefined };
  await polls.get(1000)();
  await wait(() => !p.$('#fs-live'));
  assert.equal(p.$('#fs-activity').textContent, '调用工具：Shell');
  assert.equal(p.calls.every((c) => c.url.pathname === sessionPath), true);
});
test('a running turn without live state still shows the persisted activity hint', async (t) => {
  const p = page(t, `?project=p&session=${id}`, () => ({
    id,
    title: 'No live',
    can_send: false,
    status: 'running',
    activity: '调用工具：Shell',
    messages: [],
  }));
  await wait(() => p.$('#fs-activity'));
  assert.equal(p.$('#fs-live'), null);
  assert.equal(p.$('#fs-activity').textContent, '调用工具：Shell');
});
test('workflow shows only an explicitly reported step, not accepted earlier steps', async (t) => {
  const steps = ['环境准备', '版本基线', '差异分析'];
  const rows = [null, {current: 2, total: 3, label: '版本基线'}, {current: 3, total: 3, label: '版本基线'}];
  const p = page(t, '?project=p#tab-workflow', (call) => call.url.pathname === '/api/capabilities' ? {} : ({
    runs: rows.map((step_progress, i) => ({project_id: 'p', executor: 'harness', run_id: String(i),
      steps, step_progress, status: 'running'})),
  }));
  await wait(() => p.$('.run-progress'));
  const cards = Array.from(p.doc.querySelectorAll('.run-item'));
  assert.deepEqual(cards.map(c => c.querySelector('.run-progress').textContent), [
    '运行中 · 尚未上报当前步骤', '第 2 步 / 共 3 步 · 版本基线', '运行中 · 尚未上报当前步骤',
  ]);
  assert.equal(p.doc.querySelectorAll('.chip.active').length, 1);
  assert.equal(p.$('.chip.active .chip-lbl').textContent, '版本基线 · 自动核验');
  assert.equal(p.$('.chip.done'), null);
  assert.equal(p.doc.querySelectorAll('button.chip').length, 9);
  assert.equal(p.$('button button'), null);
  cards[1].querySelector('.chip.active').click();
  await wait(() => p.$('.checkpoint-history')?.textContent.includes('暂无检查点'));
});
test('checkpoint history is append-only in the view; only the latest reported attempt can be reviewed locally', async (t) => {
  const event = (step, attempt, status) => ({ step, attempt, status, label: 'step' + step,
    summary: 'summary ' + step + '/' + attempt, evidence: '<b>check ' + step + '/' + attempt + '</b>',
    source: status === 'reported' ? 'agent' : 'operator', at: '2026-04-01T12:15:00Z' });
  const checkpoints = [event(1, 1, 'verified'), event(2, 1, 'verified'), { ...event(2, 2, 'reported'), source: 'auto', reason: '没有匹配的测试结果' }, event(3, 1, 'failed')];
  const p = page(t, '?project=p#tab-workflow', call => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname + call.url.search, '/api/workflow-checkpoint-review?project=p');
      assert.deepEqual(call.body, { run_id: 'run', step: 2, attempt: 2, confirmed: true, review_key: 'test-only-input', status: 'failed' });
      checkpoints.push(event(2, 2, 'failed'));
      return { ok: true };
    }
    return { checkpoint_review_enabled: true, runs: [{ project_id: 'p', executor: 'harness', run_id: 'run',
      status: 'idle', steps: ['step1', 'step2', 'step3'], checkpoints }] };
  });
  await wait(() => p.$('button.chip'));
  const steps = [...p.doc.querySelectorAll('button.chip')];
  assert.deepEqual(steps.map(el => el.className), ['chip done', 'chip review', 'chip fail']);
  assert.deepEqual(steps.map(el => !!el.querySelector(':scope > .step-link[aria-hidden=true]')), [true,true,false]);
  assert.ok(steps.every(el => el.querySelector(':scope > .chip-dot') && el.querySelector(':scope > .chip-lbl')));
  assert.equal(p.$('.checkpoint-history'), null);
  steps[0].click();
  await wait(() => p.$('.checkpoint-step pre')?.textContent === '<b>check 1/1</b>');
  assert.match(p.$('.checkpoint-step').textContent, /人工审核已通过，允许继续。审核不会自动恢复会话/);
  steps[1].click();
  const region = await wait(() => p.$('.checkpoint-history form')?.closest('section'));
  assert.match(region.textContent, /第 2 次 · 已上报，待核验/);
  assert.match(region.textContent, /自动核验.*核验原因：没有匹配的测试结果/);
  assert.doesNotMatch(region.textContent, /summary (1|3)\//);
  assert.equal(p.doc.querySelectorAll('.checkpoint-step').length, 1);
  assert.deepEqual(steps.map(b => b.getAttribute('aria-expanded')), ['false','true','false']);
  assert.deepEqual(steps.map(el => el.className), ['chip done', 'chip review', 'chip fail']);
  assert.equal(p.doc.getElementById(steps[1].getAttribute('aria-controls')), region);
  assert.equal(p.$('.run-more').getAttribute('aria-expanded'), 'false');
  assert.equal(region.querySelectorAll('pre').length, 1);
  assert.equal(region.querySelector('pre').textContent, '<b>check 2/2</b>');
  const prior = region.querySelector('li');
  assert.equal(prior.querySelector('pre'), null);
  prior.querySelector('button').click();
  await wait(() => prior.querySelector('pre')?.textContent === '<b>check 2/1</b>');
  assert.equal(region.querySelector('pre b'), null);
  const form = region.querySelector('form');
  assert.equal(form.closest('details'), null, 'manual action is visible on the selected checkpoint');
  assert.match(form.textContent, /不会唤醒空闲会话或授权后续模型测试/);
  p.select(form.elements.verdict, 'verified');
  await wait(() => form.querySelector('button').textContent === '审核通过，允许继续');
  form.querySelector('button').click();
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 0);
  form.elements.confirmed.click();
  p.select(form.elements.verdict, 'failed');
  p.input(form.elements.secret, 'test-only-input');
  form.querySelector('button').click();
  await wait(() => p.doc.querySelectorAll('.chip.fail').length === 2);
  assert.equal(p.$('.checkpoint-history, input[type=password]'), null);
});
test('blocked upstream step prevents confirmation, not checkpoint work; disclosures do not follow a run switch', async t => {
  const rows = ['p', 'q'].map((project_id, i) => ({ executor: 'harness', project_id, run_id: 'same', status: 'waiting_approval',
    steps: ['基线', '新版本支持模型测试'], checkpoint_gate: { blocked: true, step: i+1, label: ['基线','新版本支持模型测试'][i], status: i ? 'missing' : 'stale' },
    stale_checkpoint_steps: i ? [] : [1], checkpoints: [{ step: 1, label: '基线', attempt: 1, status: 'reported', summary: project_id, evidence: 'private-' + project_id }] }));
  const p = page(t, '#tab-workflow', call => call.url.pathname === '/api/capabilities' ? {} : { runs: rows, checkpoint_review_enabled: true });
  await wait(() => p.doc.querySelectorAll('.run-item').length === 2);
  const cards = [...p.doc.querySelectorAll('.run-item')];
  cards[0].querySelector('.run-more').click();
  await wait(() => p.btn('确认范围并继续')?.disabled);
  assert.match(p.$('.drawer').textContent, /此步通过核验后才能进入后续步骤/);
  assert.match(cards[0].textContent, /需重新上报/);
  cards[0].querySelector('.chip').click();
  await wait(() => p.$('.checkpoint-step pre')?.textContent === 'private-p');
  assert.equal(p.$('.checkpoint-step form'), null);
  cards[1].querySelector('.run-more').click();
  cards[1].querySelectorAll('.chip')[1].click();
  await wait(() => p.$('.checkpoint-history')?.textContent.includes('本步骤暂无检查点记录'));
  assert.equal(p.btn('确认范围并继续').disabled, false);
  assert.equal(p.$('.checkpoint-step pre, .checkpoint-step form'), null);
  cards[1].querySelectorAll('.chip')[1].click();
  await wait(() => !p.$('.checkpoint-history'));
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 0);
});
test('a blocked step can be recovered in the original session and the button disappears once queued', async (t) => {
  let posted = null;
  const p = page(t, '?project=p#tab-workflow', call => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname + call.url.search, '/api/workflow-control?project=p');
      posted = call.body;
      return { ok: true, step: 2 };
    }
    return { harness_online: true, checkpoint_review_enabled: true, runs: [{ executor: 'harness', project_id: 'p',
      run_id: 'run', status: 'idle', branch: 'b', steps: ['基线', '验收'],
      checkpoint_gate: { blocked: true, step: 2, label: '验收', status: 'failed' }, retry_step: posted ? null : 2 }] };
  });
  (await wait(() => p.$('.run-more'))).click();
  const recover = await wait(() => p.btn('从第 2 步恢复'));
  assert.equal(recover.disabled, false);
  recover.click();
  await wait(() => posted);
  assert.deepEqual(posted, { op: 'retry_step', run_id: 'run' });
  await wait(() => !p.btn('从第 2 步恢复'));
  assert.match(p.$('.drawer').textContent, /请求已登记/);
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 1);
});
test('a configuration gap is labelled as non-blocking and is not described as a failed check', async t => {
  const gap = { step: 1, label: '环境准备', attempt: 1, status: 'reported', source: 'auto', config_missing: true,
    reason: '项目未配置分支监视器，无法核验环境探针。', summary: '预检', evidence: 'env probe a'.padEnd(20, 'a') };
  const p = page(t, '?project=p#tab-workflow', call => call.url.pathname === '/api/capabilities' ? {} : {
    checkpoint_review_enabled: true, runs: [{ executor: 'harness', project_id: 'p', run_id: 'gap', status: 'idle',
      steps: ['环境准备', '范围确认'], checkpoints: [gap] }] });
  const chip = await wait(() => p.$('button.chip'));
  assert.match(chip.textContent, /缺项目配置，未阻塞/);
  chip.click();
  const step = await wait(() => p.$('.checkpoint-step'));
  assert.match(step.textContent, /缺项目配置，未阻塞/);
  assert.match(step.textContent, /不阻塞后续步骤/);
  assert.doesNotMatch(step.textContent, /本步尚未通过/);
  assert.match(p.$('.checkpoint-history').textContent, /项目未配置分支监视器，无法核验环境探针。/);
});
test('polling keeps the selected checkpoint open but does not open a new attempt or its review form', async t => {
  const polls = new Map(), cp = (step, attempt) => ({step, attempt, label: `s${step}`, status:'reported', summary:`summary ${attempt}`, evidence:`evidence ${step}:${attempt}`});
  const checkpoints = [cp(1,1), cp(2,1)];
  let snapshot = 0;
  const p = page(t, '?project=p#tab-workflow', call => call.url.pathname === '/api/capabilities' ? {} : {
    checkpoint_review_enabled:true, runs:[{ executor:'harness', project_id:'p', run_id:'poll', steps:['s1','s2'], branch:'b' + ++snapshot, checkpoints }],
  }, { polls });
  (await wait(() => p.$('.run-more'))).click();
  p.$('button.chip').click();
  await wait(() => p.$('.checkpoint-step pre')?.textContent === 'evidence 1:1');
  await polls.get(3000)();
  await wait(() => p.$('.meta-grid').textContent.includes('b2'));
  assert.equal(p.doc.querySelectorAll('.checkpoint-step form').length, 1);
  assert.equal(p.doc.querySelectorAll('.checkpoint-step pre').length, 1);
  checkpoints.push(cp(1,2));
  await polls.get(3000)();
  await wait(() => !p.$('.checkpoint-history'));
  assert.equal(p.$('.checkpoint-step pre, .checkpoint-step form'), null);
  p.$('button.chip').click();
  await wait(() => p.$('.checkpoint-step pre')?.textContent === 'evidence 1:2');
});
test('legacy checkpoint preview is an explicit read-only request scoped to one attempt', async t => {
  const polls = new Map(), calls = [];
  const event = (step, attempt) => ({ step, label: `s${step}`, attempt, source: 'agent', status: 'reported' });
  const checkpoints = [event(1,1), event(1,2), event(2,1)];
  const p = page(t, '?project=p#tab-workflow', call => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname + call.url.search, '/api/workflow-checkpoint-preview?project=p');
      calls.push(call.body);
      return { ...call.body, status: 'verified', reason: '独立复核结果' };
    }
    return { checkpoint_preview_enabled: true, runs: [{ project_id:'p', executor:'harness', run_id:'run', steps:['s1','s2'], checkpoints }] };
  }, { polls });
  (await wait(() => p.$('button.chip'))).click();
  const previous = await wait(() => [...p.doc.querySelectorAll('.checkpoint-history li button')].find(b=>b.textContent==='只读复核'));
  await polls.get(3000)(); assert.equal(calls.length, 0);
  previous.click(); await wait(() => p.$('.checkpoint-history li')?.textContent.includes('只读预览：核验通过 · 独立复核结果'));
  assert.deepEqual(calls,[{ run_id:'run', step:1, attempt:1 }]);
  assert.ok(p.$('button.chip').classList.contains('review')); assert.equal(p.$('.checkpoint-history form'),null);
  p.doc.querySelectorAll('button.chip')[1].click(); await wait(() => p.$('.checkpoint-step strong')?.textContent.includes('第 2 步'));
  assert.doesNotMatch(p.$('.checkpoint-history').textContent,/独立复核结果/);
});
test('absent review capability leaves checkpoint history read-only', async (t) => {
  const p = page(t, '?project=p#tab-workflow', call => call.url.pathname === '/api/capabilities' ? {} : ({
    runs: [{ project_id: 'p', executor: 'harness', run_id: 'run', steps: ['test'], checkpoints: [
      { step: 1, label: 'test', source:'agent', status: 'reported', attempt: 1, summary: 'testing', evidence: 'test output' },
    ] }],
  }));
  (await wait(() => p.$('button.chip'))).click();
  await wait(() => p.$('.checkpoint-history')?.textContent.includes('此页面仅供查看'));
  assert.match(p.$('.checkpoint-history').textContent, /python -I scripts\/configure_checkpoint_review.py/);
  assert.equal(p.$('.checkpoint-history form'), null);
  assert.equal(p.btn('只读复核'), undefined);
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 0);
});
test('operator may separately request continuation with a valid reported attempt; queued is not resumed', async t => {
  const cp = {step:1, attempt:1, label:'基线', status:'reported', source:'agent', evidence:'proof'};
  const checkpoints = [cp];
  const p = page(t, '?project=p#tab-workflow', call => {
    if (call.url.pathname === '/api/capabilities') return {};
    if (call.method === 'POST') {
      assert.equal(call.url.pathname, '/api/workflow-checkpoint-review');
      assert.equal(call.headers['X-FL-Operator-UI'], 'checkpoint');
      assert.deepEqual(call.body, {run_id:'r', step:1, attempt:1, status:'verified', confirmed:true, review_key:'local-test', continue_after:true});
      checkpoints.push({...cp, source:'operator', status:'verified'});
      return {ok:true, continuation:{state:'queued'}};
    }
    return {checkpoint_review_enabled:true, runs:[{run_id:'r', project_id:'p', session:'sid', executor:'harness', steps:['基线','验收'], status:'idle', checkpoints}]};
  });
  (await wait(() => p.$('button.chip'))).click();
  const form = await wait(() => p.$('.checkpoint-history form'));
  p.select(form.elements.verdict, 'verified');
  const resume = await wait(() => form.elements.continue_after);
  assert.equal(resume.checked, false);
  form.elements.confirmed.click(); resume.click(); p.input(form.elements.secret,'local-test');
  form.querySelector('button').click();
  await wait(() => p.$('.run-item').textContent.includes('已登记原会话续跑请求，尚未确认执行'));
  assert.equal(p.calls.filter(c => c.method === 'POST').length, 1);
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
  (await wait(() => p.$('.run-more'))).click();
  (await wait(() => p.btn('确认范围并继续'))).click();
  await wait(() => p.doc.body.textContent.includes('请填写模型和测试范围'));
  assert.equal(approved, false);
  p.input(p.$('#scope-draft'), 'mock local model only');
  await wait(() => p.$('#scope-draft').value === 'mock local model only');
  p.btn('确认范围并继续').click();
  await wait(() => approved && !p.$('#scope-draft'));
  assert.equal(p.calls.filter((c) => c.method === 'POST').length, 1);
});
test('run detail shows the assembled prompt when present and omits it when missing', async (t) => {
  const runs = [
    { project_id: 'p', executor: 'harness', run_id: 'h1', label: 'Harness', prompt: 'Harness assembled prompt', steps: [] },
    { project_id: 'p', executor: 'flagscale', run_id: 'f1', label: 'FlagScale', prompt: 'FlagScale assembled prompt', steps: [] },
    { project_id: 'p', executor: 'harness', run_id: 'h2', label: 'No prompt', prompt: '', steps: [] },
  ];
  const p = page(t, '?project=p#tab-workflow', (call) =>
    call.url.pathname === '/api/capabilities' ? {} : { runs },
  );
  await wait(() => p.doc.querySelectorAll('.run-more').length === 3);
  const toggle = (i) => p.doc.querySelectorAll('.run-more')[i].click();
  toggle(0);
  await wait(() => p.$('#run-prompt pre')?.textContent === 'Harness assembled prompt');
  assert.equal(p.$('#run-prompt summary').textContent, '我们组装的 Prompt');
  toggle(1);
  await wait(() => p.$('#run-prompt pre')?.textContent === 'FlagScale assembled prompt');
  toggle(2);
  await wait(() => p.$('.run-item:nth-child(3) .drawer'));
  assert.equal(p.$('#run-prompt'), null);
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

test('Codex links preselect the workflow and branch without starting a run or silently replacing missing branches', async t => {
  for (const branch of ['dev/test', 'removed']) {
    const p = page(t, '?project=p&kind=precision_check&branch=' + encodeURIComponent(branch) + '#tab-new-workflow',
      ({ url }) => ({
        '/api/workflow-runs': { runs: [] },
        '/api/projects': { projects: [{ id: 'p', engine: true }] },
        '/api/branches': { branch: 'main', branches: ['main','dev/test'] },
        '/api/task-options': { backends: ['cuda'] },
      }[url.pathname] || {}));
    await wait(() => p.$('#nwf-branch')?.disabled === false);
    assert.equal(p.$('#nwf-wf-type').value, 'precision_check');
    assert.equal(p.$('#nwf-branch').value, branch === 'removed' ? '' : branch);
    assert.equal(p.$('#nwf-backend').value, '');
    assert.equal(p.calls.some(c => c.method === 'POST'), false);
  }
});

test('Codex handoff respects available backends and keeps unknown targets unselected', async t => {
  for (const backend of ['ascend', 'removed']) {
    const p = page(t, '?project=sglang&kind=backend_adapt&branch=dev&backend=' + backend + '&executor=flagscale#tab-new-workflow',
      ({ url }) => ({
        '/api/workflow-runs': { runs: [] },
        '/api/projects': { projects: [{ id: 'sglang', engine: 'sglang' }] },
        '/api/branches': { branch: 'dev', branches: ['dev'] },
        '/api/task-options': { backends: ['ascend'] },
      }[url.pathname] || {}));
    await wait(() => p.$('#nwf-backend option[value="ascend"]'));
    assert.equal(p.$('#nwf-backend').value, backend === 'removed' ? '' : backend);
    assert.equal(p.$('#nwf-executor').value, 'flagscale');
    assert.equal(p.$('#nwf-submit').disabled, backend === 'removed');
    assert.match(p.$('.nwf-plan').textContent, /6 步.*infer-sglang-hw-adapt/);
    assert.equal(p.calls.some(c => c.method === 'POST'), false);
  }
});

for (const executor of ['harness', 'flagscale']) {
  test('precision alignment keeps its own goal and selected backend for ' + executor, async (t) => {
    const p = page(t, '?project=p#tab-new-workflow', ({ url }) => ({
      '/api/workflow-runs': { runs: [], plans: { precision_check: ['环境准备', '精度对齐报告'] } },
      '/api/projects': { projects: [{ id: 'p', engine: true }] },
      '/api/branches': { branch: 'main', branches: ['main'] },
      '/api/branch-status': { branch: 'main', upstream_version: 'v1' },
      '/api/task-options': { backends: ['ascend'], machine_profiles: [] },
      '/api/workflow-preview': { prompt: url.searchParams.get('kind') + ' preview' },
    }[url.pathname] || {}));
    await wait(() => p.$('#nwf-goal')?.value === 'version_upgrade preview');
    p.input(p.$('#nwf-goal'), 'Edited upgrade prompt');
    p.select(p.$('#nwf-wf-type'), 'precision_check');
    assert.equal(p.$('#nwf-wf-type').selectedOptions[0].textContent, '精度对齐');
    assert.equal(p.$('#nwf-backend').value, '');
    p.$('#nwf-submit').click();
    await wait(() => p.doc.body.textContent.includes('精度对齐需要选择一个目标后端'));
    assert.equal(p.calls.some(c => c.method === 'POST'), false);
    p.select(p.$('#nwf-backend'), 'ascend');
    await wait(() => p.$('#nwf-goal').value === 'precision_check preview');
    assert.deepEqual([...p.doc.querySelectorAll('.nwf-plan li')].map(li => li.lastChild.textContent), ['环境准备', '精度对齐报告']);
    assert.match(p.$('.nwf-plan').textContent, /infer-precision-check.*人工复核/);
    p.input(p.$('#nwf-precision-model'), 'test v1');
    p.input(p.$('#nwf-precision-baseline'), 'reference v1');
    p.input(p.$('#nwf-precision-cases'), 'case A');
    p.input(p.$('#nwf-precision-threshold'), 'error < 0.01');
    p.input(p.$('#nwf-goal'), 'Check reference and candidate');
    p.select(p.$('#nwf-wf-type'), 'version_upgrade');
    assert.equal(p.$('#nwf-goal').value, 'Edited upgrade prompt');
    p.select(p.$('#nwf-wf-type'), 'precision_check');
    p.select(p.$('#nwf-backend'), 'ascend');
    p.select(p.$('#nwf-executor'), executor);
    p.$('#nwf-submit').click();
    const sent = await wait(() => p.calls.find(c => c.method === 'POST'));
    const workflow = executor === 'flagscale' ? sent.body.workflow : sent.body;
    assert.equal(workflow.kind, 'precision_check');
    assert.equal(workflow.backend, 'ascend');
    assert.equal(sent.body.goal, 'Check reference and candidate\n模型与修订：test v1\n原生基线：reference v1\n测试用例：case A\n验收阈值：error < 0.01');
    assert.ok(!p.calls.some(c => c.url.href.includes('reference+v1')));
    assert.equal(p.doc.querySelectorAll('#nwf-precision-model').length, 1);
  });
}

test('default Harness creation prefills the assembled prompt and respects manual edits', async (t) => {
  const p = page(t, '?project=p#tab-new-workflow', (call) => {
    const fixtures = {
      '/api/capabilities': {},
      '/api/workflow-runs': { runs: [] },
      '/api/projects': { projects: [{ id: 'p', label: 'Project', engine: true, status: { branch: 'main' } }] },
      '/api/branches': { branch: 'main', branches: ['main'] },
      '/api/branch-status': { branch: 'main', head: '123456789012345', upstream_version: 'v1' },
      '/api/task-options': { backends: ['cuda'], machine_profiles: [] },
      '/api/upstream-tags': { tags: [] },
      '/api/workflow-preview': { prompt: 'Generated preview' },
      '/api/workflow-control': {},
    };
    return fixtures[call.url.pathname];
  });
  await wait(() => p.$('#nwf-goal')?.value === 'Generated preview');
  assert.equal(p.$('#nwf-executor').value, 'harness');
  assert.equal(p.calls.filter((c) => c.url.pathname === '/api/workflow-preview').length, 1);
  assert.match(p.doc.body.textContent, /已自动填写提示词/);
  // A manual edit survives a later preview refetch.
  p.input(p.$('#nwf-goal'), 'My own Harness goal');
  p.input(p.$('#nwf-upstream'), 'v2');
  await wait(() =>
    p.calls.some(
      (c) => c.url.pathname === '/api/workflow-preview' && c.url.searchParams.get('upstream') === 'v2',
    ),
  );
  assert.equal(p.$('#nwf-goal').value, 'My own Harness goal');
  p.$('#nwf-submit').click();
  const sent = await wait(() => p.calls.find((c) => c.method === 'POST'));
  assert.equal(sent.url.pathname, '/api/workflow-control');
  assert.equal(sent.url.search, '?project=p');
  assert.equal(sent.body.op, 'create');
  assert.equal(sent.body.goal, 'My own Harness goal');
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

test('reviewing a changed workflow scope keeps a reversible draft and sends only the confirmed target', async t => {
  let unavailable = true;
  const p = page(t, '?project=p#tab-new-workflow', ({ url }) => {
    if (url.pathname === '/api/workflow-preview') {
      if (unavailable) throw Error('缺少升级技能');
      return { prompt: '本次任务：升级 ' + url.searchParams.get('branch'), skill: 'upgrade-skill' };
    }
    return ({
      '/api/projects': { projects: [{ id: 'p', engine: true }] },
      '/api/branches': { branch: 'main', branches: ['main', 'dev'] },
      '/api/branch-status': { branch: url.searchParams.get('branch'), upstream_version: 'v1' },
    })[url.pathname] || {};
  });
  await wait(() => p.$('[role=alert]')?.textContent.includes('缺少升级技能'));
  assert.equal(p.$('#nwf-submit').disabled, true);
  unavailable = false;
  p.btn('重新生成').click();
  const goal = await wait(() => p.$('#nwf-goal').value.includes('main') && p.$('#nwf-goal'));
  assert.match(p.doc.body.textContent, /upgrade-skill/);
  p.input(goal, goal.value + ' 手动补充');
  p.select(p.$('#nwf-branch'), 'dev');
  await wait(() => p.btn('已核对，保留草稿'));
  assert.equal(p.$('#nwf-submit').disabled, true);
  assert.match(goal.value, /main 手动补充/);
  (await wait(() => p.btn('使用当前模板'))).click();
  await wait(() => goal.value === '本次任务：升级 dev');
  p.btn('恢复手动草稿').click();
  await wait(() => goal.value.includes('手动补充'));
  assert.equal(p.$('#nwf-submit').disabled, true);
  p.input(goal, goal.value.replace('main', 'dev'));
  p.btn('已核对，保留草稿').click();
  await wait(() => !p.$('#nwf-submit').disabled);
  assert.ok(p.calls.every(c => c.method === 'GET' && !c.url.searchParams.get('goal')));
  p.$('#nwf-submit').click();
  const sent = await wait(() => p.calls.find(c => c.method === 'POST'));
  assert.equal(sent.body.branch, 'dev');
  assert.equal(sent.body.goal, '本次任务：升级 dev 手动补充');
});

test('attention filter and shortcut follow the blocking checkpoint without granting approval', async t => {
  const run = { executor: 'harness', project_id: 'p', kind: 'precision_check', backend: 'cuda',
    branch: 'dev', steps: ['环境准备', '精度对齐报告'], checkpoints: [] };
  const gate = { blocked: true, step: 2, label: '精度对齐报告' };
  const runs = [
    { ...run, run_id: 'one', status: 'completed', checkpoint_gate: { ...gate, status: 'reported' } },
    { ...run, run_id: 'two', status: 'running', checkpoint_gate: { ...gate, status: 'missing' } },
    { ...run, run_id: 'three', status: 'passed' },
    { ...run, run_id: 'four', status: 'idle', checkpoint_gate: { ...gate, status: 'stale' } },
  ];
  const p = page(t, '?project=p#tab-workflow', () => ({ runs }));
  await wait(() => p.$('.run-context'));
  assert.deepEqual([...p.doc.querySelectorAll('.stat-val')].map(el => el.textContent), ['4','1','1','2','0']);
  p.btn('只看待处理').click();
  await wait(() => p.doc.querySelectorAll('.run-item:not([hidden])').length === 2);
  assert.match(p.$('.run-context').textContent, /dev · cuda · Harness.*人工复核精度报告/);
  p.$('.run-context button').click();
  await wait(() => p.$('.checkpoint-history')?.textContent.includes('第 2 步'));
  p.btn('显示全部').click();
  await wait(() => p.doc.querySelectorAll('.run-item:not([hidden])').length === 4);
  assert.ok(p.calls.every(c => c.method === 'GET'));
});

test('typing and live heartbeats reuse history, including when older messages arrive', async t => {
  const polls = new Map();
  const at = '2025-01-01T12:00:00Z';
  const row = {
    id, status: 'running', can_steer: true,
    messages: [{ role: 'user', text: 'original', at }, { role: 'user', text: 'second', at }],
    live: { phase: 'thinking', age_sec: 0, elapsed_sec: 1 },
  };
  const p = page(t, '?session=' + id, () => row, { polls });
  const original = await wait(() => p.$('#fs-history .user'));
  const format = p.w.Date.prototype.toLocaleTimeString;
  let formats = 0;
  p.w.Date.prototype.toLocaleTimeString = function (...args) {
    if (+this === Date.parse(at)) formats++;
    return format.apply(this, args);
  };
  p.input(p.$('#fs-text'), 'draft');
  await wait(() => !p.$('#fs-send').disabled);
  row.live.elapsed_sec++;
  await polls.get(1000)();
  await wait(() => p.$('#fs-live').textContent.includes('已运行 2 秒'));
  assert.equal(formats, 0, 'no historical message was rendered again');
  row.messages.unshift({ role: 'assistant', text: 'older', at: '2025-01-01T11:00:00Z' });
  await polls.get(1000)();
  await wait(() => p.$('#fs-history p').textContent === 'older');
  assert.equal(p.$('#fs-history .user'), original);
  assert.equal(original.querySelector('p').textContent, 'original');
  assert.equal(p.$('#fs-text').value, 'draft');
});

test('editing a scope and polling a different run preserve the open review and per-run draft', async t => {
  const polls = new Map(), at = '2025-02-01T12:00:00Z';
  const runs = ['one', 'two'].map(run_id => ({
    executor: 'harness', project_id: 'p', run_id, status: 'waiting_approval', steps: ['step'],
    checkpoints: [{ step: 1, label: 'step', status: 'reported', attempt: 1, at }],
  }));
  const p = page(t, '?project=p', c => c.url.pathname === '/api/capabilities' ? {} : { runs }, { polls });
  (await wait(() => p.$('.chip'))).click();
  await wait(() => p.$('.checkpoint-step'));
  const format = p.w.Date.prototype.toLocaleString;
  let formats = 0;
  p.w.Date.prototype.toLocaleString = function (...args) {
    if (+this === Date.parse(at)) formats++;
    return format.apply(this, args);
  };
  const buttons = p.doc.querySelectorAll('.run-more');
  buttons[0].click();
  p.input(await wait(() => p.$('#scope-draft')), 'first scope');
  buttons[1].click();
  await wait(() => buttons[1].getAttribute('aria-expanded') === 'true');
  assert.equal(p.$('#scope-draft').value, '');
  buttons[0].click();
  await wait(() => p.$('#scope-draft')?.value === 'first scope');
  await polls.get(3000)();
  runs[1].label = 'changed';
  await polls.get(3000)();
  await wait(() => p.doc.body.textContent.includes('changed'));
  assert.equal(formats, 0);
  assert.equal(p.$('#scope-draft').value, 'first scope');
});
