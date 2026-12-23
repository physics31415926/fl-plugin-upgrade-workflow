const assert = require('node:assert/strict');
const test = require('node:test');
const {dashboard, until, snapshot, deferred} = require('./dashboard_fixture.cjs');

for (const page of ['vllm', 'sglang']) {
  test(`${page} pins its project regardless of a conflicting query and local branch CI`, async t => {
    const other = page === 'vllm' ? 'sglang' : 'vllm';
    const status = snapshot({branch_ci:{status:'failed'}, backends:[
      {id:'cuda',label:'A',integration:{status:'merged'},ci:{status:'passed',scope:'merged-pr'},current_ci:{status:'failed',detail:'later run'},pr:{number:777}},
      {id:'ascend',label:'B',integration:{status:'open'},ci:{status:'missing'},pr:{number:222}},
    ]});
    const ui=dashboard(t,page,{url:`https://fixture.invalid/team/${page}?project=${other}`,status,caps:{read_only:true,refresh:false,sessions:true,adaptation_tasks:true}});
    await until(()=>ui.document.querySelectorAll('article.backend').length===2);
    const [a,b]=ui.document.querySelectorAll('article.backend');
    assert.match(a.textContent,/PR #777/); assert.doesNotMatch(b.textContent,/777|later run/);
    assert.match(a.textContent,/后续分支 CI/);assert.match(ui.$('#branch-ci').textContent,/失败/);
    assert.match(ui.$('#ci-count').textContent,/1 \/ 2/);assert.equal(ui.$('#refresh-remote').hidden,true);
    assert.equal(ui.$('.task-followup'),null);assert.equal(ui.$('#machines-panel'),null);
    assert.equal(ui.$('a#new-task-link'),null);
    assert.ok(ui.calls.every(c=>c.url.searchParams.get('project')===page));
    assert.ok(ui.calls.every(c=>c.url.pathname.startsWith('/team/api/')));
    assert.ok(!ui.calls.some(c=>c.route==='codex-sessions'));
    assert.equal(ui.$('#branch-select').value,status.branch,'use the configured default unless the URL names a branch');
    assert.ok(ui.$('#tasks-panel'),'native read-only tasks remain enabled independently of private sessions');
  });
}
test('monitor device card text is not parsed as markup; device refresh preserves project',async t=>{
  let label='<b>device label</b>';
  const ui=dashboard(t,'index',{routes:{devices:()=>({devices:[{id:'one',label,backend:'cuda',available:true}]})}});
  await until(()=>ui.$('#home-device-grid')?.textContent.includes(label));
  assert.equal(ui.$('#device-hero').hidden,false);assert.equal(ui.$('#home-legacy').hidden,true);assert.equal(ui.$('#home-device-grid b'),null);
  label='updated device';ui.$('#home-refresh-devices').click();await until(()=>ui.$('#home-device-grid').textContent.includes(label));
  assert.equal(ui.calls.filter(c=>c.route==='devices').length,2);
  assert.ok(ui.calls.filter(c=>c.route==='devices').every(c=>c.url.searchParams.get('project')==='sglang'));
});

test('unresolved scenario definitions stay inspectable without masking PR CI or collection errors',async t=>{
  const warning={source:'examples/demo.py',detail:'Graph mode is determined at runtime'};
  const status=snapshot({errors:['API unavailable'],case_discovery:{warnings:[warning,warning]},backends:[
    {id:'cuda',label:'CUDA',ci:{status:'passed',scope:'merged-pr'},integration:{status:'merged'},pr:{number:777}},
  ]});
  const ui=dashboard(t,'sglang',{status});
  await until(()=>ui.$('#notice')?.textContent.includes('API unavailable'));
  assert.doesNotMatch(ui.$('#notice').textContent,/Graph mode/);
  const note=[...ui.document.querySelectorAll('details')].find(d=>d.textContent.includes('Graph mode'));
  assert.ok(note);assert.equal(note.open,false);assert.equal(note.querySelectorAll('li').length,1);
  assert.match(ui.$('#ci-count').textContent,/1 \/ 1/);
});

test('nullable collector fields do not blank a project; slow session reads do not block native tasks',async t=>{
  const branch=deferred(),cards=deferred();
  const s=snapshot({backends:[{id:'cuda',label:'Platform A',pr:null,ci:null,gate:null,integration:null,acceptance:null}]});
  const ui=dashboard(t,'vllm',{caps:{adaptation_tasks:true},routes:{'branch-status':()=>branch.promise,'codex-sessions':()=>cards.promise,'adaptation-tasks':()=>({tasks:[{id:'one',backend:'cuda',branch:s.branch,source:'codex_native',status:'running',progress_summary:'fixture progress'}]})}});
  await until(()=>ui.$('#observed-task-list')?.textContent.includes('fixture progress'));
  branch.resolve(s);
  await until(()=>ui.$('#backend-list')?.textContent.includes('Platform A'));
  assert.equal(ui.$('.acceptance-evidence'),null,'collapsed cards do not construct potentially large matrices');
  ui.$('.backend-toggle').click();await until(()=>ui.$('.acceptance-evidence'));
  cards.resolve({sessions:[]});await until(()=>ui.$('#task-list')?.textContent==='');
  assert.ok(ui.$('main'));assert.equal(ui.$('#tasks-notice').hidden,true);
  assert.equal(ui.$('#new-task-link'),null,'no task workbench entry in the writable view');
  assert.ok(!ui.calls.some(c=>c.route==='devices'));
});
