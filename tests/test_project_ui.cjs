const test = require('node:test');
const assert = require('node:assert/strict');
const {dashboard,until,snapshot,backend,project} = require('./dashboard_fixture.cjs');

for (const [page,modulePath] of [['detail','../web/react/project-model.mjs'],['overview','../web/react/overview-data.js']]) {
  test(`${page}: only current, active task records may appear in a branch summary`,async()=>{
    const {isActiveTask}=await import(modulePath);
    for(const status of ['prepared','starting','running','waiting_approval','waiting_input','interrupting']){
      assert.ok(isActiveTask({status,stale:true}));assert.equal(isActiveTask({status,historical:true}),false);
    }
    for(const status of ['completed','failed','interrupted','disconnected','unknown',null])assert.equal(isActiveTask({status}),false);
  });
  test(`${page}: accepted backend CI belongs to its PR; branch-scoped results become stale`,async()=>{
    const {effectiveCi,effectiveGate}=await import(modulePath);
    for (const status of ['passed','partial','failed','running','unknown','skipped']) {
      const item={...backend,ci:{...backend.ci,status},current_ci:{status:'failed',scope:'branch',commit:'later'}};
      assert.equal(effectiveCi(item,'later'),status);
    }
    assert.equal(effectiveCi({ci:{status:'passed',scope:'branch',commit:'old'}},'later'),'stale');
    for(const gate of [{status:'passed',latest_commit:'old'}, {status:'missing'}, undefined]) {
      for(const status of ['passed','partial']) assert.equal(effectiveGate({...backend,gate,acceptance_records:[{status}]},'new'),'passed');
      for(const records of [[],[{status:'reference'}],[{status:'failed'}]]) {
        const item={...backend,gate,acceptance_records:records};
        assert.equal(effectiveGate(item,'new'),gate?.status==='passed'?'stale':gate?.status||'unknown');
      }
    }
  });
}
test('detail evidence links retain project, branch, model and scenario and display only matching rows',async t=>{
  const query=new URLSearchParams({branch:project.default_branch,model:'m1',mode:'eager',scenario:'one',backend:'cuda'});
  const status=snapshot({models:['m1','m2'],modes:['eager','graph'],cases:[{scenario:'one',models:['m1'],modes:['eager']},{scenario:'two',models:['m2'],modes:['graph']}],backends:[{...backend,acceptance:{status:'passed'},gate:{status:'passed',latest_commit:'old',total:2,passed:1},results:[{model:'m1',mode:'eager',scenario:'one',status:'passed',evidence_url:'/api/branch-evidence?'+query}]}]});
  const ui=dashboard(t,'sglang',{status});
  (await until(()=>ui.$('.backend-toggle'))).click();
  const details=await until(()=>ui.$('.backend-detail:not([hidden]) details.acceptance-evidence'));
  assert.equal(details.open,false); details.querySelector('summary').click();
  assert.match(details.textContent,/证据过期/);
  const groups=[...details.querySelectorAll('.matrix-group')];
  assert.deepEqual(groups.map(group=>[...group.querySelectorAll('.case-path')].map(x=>x.textContent)),[['one'],[],[],['two']]);
  const url=new URL(details.querySelector('.case-evidence a').href);
  assert.equal(url.pathname,'/team/api/branch-evidence');
  assert.deepEqual(Object.fromEntries(url.searchParams),{...Object.fromEntries(query),project:'sglang'});
  assert.equal(ui.$('#gate-count').textContent,'1 / 1');
  assert.equal(ui.$('#case-count').textContent,'0 / 2');
});
test('overview shows per-backend CI and distinct per-project navigation, not branch-wide CI',async t=>{
  const status=snapshot({branch_ci:{status:'failed',url:'https://github.com/example/plugin/actions/runs/456'},backends:[{...backend,id:'ascend',label:'Ascend',ci:{status:'failed'}},{...backend,gate:{total:20,requests_total:104}}]});
  const vllm={id:'vllm',engine:'vllm',label:'vLLM',default_branch:'v/next'};
  const ui=dashboard(t,'overview',{routes:{projects:()=>({projects:[vllm,project]}),'projects-status':()=>({projects:[{id:vllm.id,status:{...status,branch:vllm.default_branch}},{id:project.id,status}]})}});
  await until(()=>ui.document.querySelectorAll('tr[data-backend]').length===4);
  const rows=[...ui.document.querySelectorAll('tr[data-backend]')];
  assert.deepEqual(rows.map(row=>row.dataset.backend),['cuda','ascend','cuda','ascend']);
  assert.deepEqual(rows.slice(0,2).map(row=>row.cells[2].textContent),['通过','失败']);
  assert.match(ui.$('.collection').textContent,/20 场景.*104 请求/);
  assert.ok(!ui.$('a[href*="actions/runs/456"]'));
  const links=[...ui.document.querySelectorAll('a[href*="monitor?"]')].map(a=>new URL(a.href));
  assert.deepEqual(links.map(url=>[url.pathname,url.searchParams.get('project'),url.searchParams.get('branch')]),[['/team/monitor','vllm','v/next'],['/team/monitor','sglang',project.default_branch]]);
});
