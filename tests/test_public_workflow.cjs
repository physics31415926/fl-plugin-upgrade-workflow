const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const web = path.join(__dirname, '../web');
const {JSDOM} = require('node:module').createRequire(path.join(web, 'package.json'))('jsdom');
const base = 'https://dashboard.example/lan/team/';
const projects = [{id:'vllm',label:'vLLM'},{id:'sglang',label:'SGLang'}];

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail(`timed out: ${check}`);
}
function mount(t, template, bundle, url, reply) {
  const dom = new JSDOM(fs.readFileSync(path.join(web,'templates',template+'.html'),'utf8'), {
    url:base + url, runScripts:'outside-only', pretendToBeVisual:true,
  });
  t.after(() => dom.window.close());
  const {window:w} = dom, doc = w.document, calls = [];
  w.fetch = async (input, options) => {
    const url = new URL(input, w.location);
    calls.push([options?.method || 'GET',url.pathname+url.search]);
    const data = await reply(url);
    return {ok: data !== null, json:async () => data};
  };
  const script = doc.querySelector('script[defer]');
  assert.equal(script.src, base+'assets/react/'+bundle+'.js');
  w.eval(fs.readFileSync(path.join(web,'assets/react',bundle+'.js'),'utf8'));
  return {w, doc, calls};
}

test('public page renders genuine workflow runs, not private session details, and switches project', async t => {
  const {doc,w,calls} = mount(t,'public_workflow','public_workflow','workflow?project=sglang',url => {
    if (url.pathname.endsWith('api/projects')) return {projects};
    if (url.searchParams.get('project') === 'vllm') return {runs:[]};
    return {runs:[{kind:'version_upgrade',executor:'harness',status:'running',backend:'cuda',
      started_at:'2026-01-02T03:04:05Z',machine:'private-host-test',prompt:'private-goal-test',branch:'private-branch-test'},
      {kind:'precision_check',executor:'flagscale',backend:'ascend',status:'running'}]};
  });
  await waitFor(() => doc.querySelector('tbody tr'));
  assert.match(doc.querySelector('tbody').textContent,/版本升级DeepSeek Harnesscuda运行中/);
  assert.match(doc.querySelector('tbody').textContent,/精度对齐FlagScale Agentascend运行中/);
  assert.doesNotMatch(doc.body.textContent,/private-/);
  assert.equal(doc.querySelector('select').value,'sglang');
  const select = doc.querySelector('select');
  select.value='vllm'; select.dispatchEvent(new w.Event('change',{bubbles:true}));
  await waitFor(() => doc.body.textContent.includes('此项目暂无公开'));
  assert.equal(doc.querySelector('tbody'),null);
  assert.equal(w.location.search,'?project=vllm');
  assert.deepEqual(calls,[['GET','/lan/team/api/projects'],['GET','/lan/team/api/public-workflows?project=sglang'],['GET','/lan/team/api/public-workflows?project=vllm']]);
});

test('unavailable public feed remains an error and retry only reads that feed', async t => {
  let reads=0;
  const {doc,calls} = mount(t,'public_workflow','public_workflow','workflow',url => url.pathname.endsWith('api/projects') ? {projects} : ++reads===1 ? null : {runs:[]});
  await waitFor(() => doc.body.textContent.includes('运行记录暂不可用'));
  assert.doesNotMatch(doc.body.textContent,/此项目暂无公开/);
  doc.querySelector('button').click();
  await waitFor(() => doc.body.textContent.includes('此项目暂无公开'));
  assert.deepEqual(calls.slice(1),Array(2).fill(['GET','/lan/team/api/public-workflows?project=vllm']));
});

for (const [template,bundle,url] of [['devices','devices','?project=sglang'],['sglang','project','sglang']]) {
  test(`workflow navigation from ${template} stays within the public mount and project`, async t => {
    const {doc} = mount(t,template,bundle,url,u => u.pathname.endsWith('api/projects') ? {projects} :
      u.pathname.endsWith('api/capabilities') ? {read_only:true, public_workflow:true, devices:false} : {collection:{has_snapshot:false}});
    await waitFor(() => [...doc.querySelectorAll('.sitenav a')].some(a => a.href===base+'workflow?project=sglang'));
    assert.ok([...doc.querySelectorAll('.sitenav a')].every(a => a.href.startsWith(base) && !a.href.includes('/sessions')));
  });
}
