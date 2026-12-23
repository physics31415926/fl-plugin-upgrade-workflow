const test = require('node:test');
const assert = require('node:assert/strict');
const {dashboard, until, deferred, snapshot, project} = require('./dashboard_fixture.cjs');
const next = project.default_branch;
const turn=()=>new Promise(resolve=>setTimeout(resolve,20));
for (const page of ['overview','sglang']) {
  const overview=page==='overview';
  const select=ui=>ui.$(overview?'#projects select':'#branch-select');
  const region=ui=>ui.$(overview?'#projects':'#backend-list');
  const metrics=ui=>[...ui.document.querySelectorAll(overview?'.metrics strong':'#merged-count,#ci-count,#gate-count,#case-count')];
  const text=ui=>ui.document.body.textContent;
  const aggregate=status=>({projects:[{id:project.id,status,adaptation_tasks:[]}]});
  const pollRoute=overview?'projects-status':'branch-status';
  test(`${page}: branch switch clears stale rows, counters and version; obsolete polls cannot undo a switch back`,async t=>{
    const slow=deferred(),old=snapshot(),fresh=snapshot({upstream_version:'new-version'});
    let polling=false;
    const routes={'branch-status':u=>u.searchParams.get('branch')==='older'?snapshot({branch:'older',upstream_version:'older-version',backends:[]}):fresh};
    const branch=routes['branch-status'];
    routes[pollRoute]=u=>{if(!polling)return overview?aggregate(old):old; if(polling==='pending') {polling=true;return slow.promise;} return overview?aggregate(fresh):branch(u);};
    const ui=dashboard(t,page,{routes});
    await until(()=>region(ui)?.textContent.includes('PR #123'),'initial backend');
    polling='pending';ui.poll(15000);await until(()=>polling===true,'in-flight poll');
    const switching=deferred();routes['branch-status']=u=>u.searchParams.get('branch')==='older'?switching.promise:branch(u);
    ui.change(select(ui),'older');
    await until(()=>!region(ui).textContent.includes('PR #123'),'cleared old rows');
    assert.doesNotMatch(text(ui),/0\.5\.18/);
    assert.ok(metrics(ui).length>=3 && metrics(ui).every(node=>node.textContent==='—'));
    switching.resolve(snapshot({branch:'older',upstream_version:'older-version',backends:[]}));
    await until(()=>text(ui).includes('older-version'),'older version');
    ui.change(select(ui),next);await until(()=>text(ui).includes('new-version'),'new version on return');
    slow.resolve(overview?aggregate(old):old);await turn();
    assert.equal(select(ui).value,next);assert.match(text(ui),/new-version/);assert.doesNotMatch(text(ui),/0\.5\.18/);
  });
  test(`${page}: same-branch cache survives background collection, errors, and mismatched manual refresh`,async t=>{
    const saved=snapshot({collection:{has_snapshot:true,cached:true,refreshing:true}});
    let latest=saved;
    const ui=dashboard(t,page,{routes:{[pollRoute]:()=>overview?aggregate(latest):latest,'branch-refresh':()=>snapshot({branch:'unexpected',upstream_version:'wrong-version'})}});
    await until(()=>text(ui).includes('后台更新中')&&region(ui)?.textContent.includes('PR #123'));
    latest=snapshot({backends:[],observed_at:null,collection:{has_snapshot:false,refreshing:true}});
    ui.poll(15000);await turn();assert.match(region(ui).textContent,/PR #123/);assert.match(text(ui),/2024/);
    latest={...saved,collection:{has_snapshot:true,error:'fixture unavailable'}};
    ui.poll(15000);await until(()=>text(ui).includes('fixture unavailable'));
    assert.match(region(ui).textContent,/PR #123/);assert.match(text(ui),/保留上次采集结果/);
    const refresh=overview?[...ui.document.querySelectorAll('#projects button')].find(b=>/刷新/.test(b.textContent)):ui.$('#refresh-remote');
    assert.ok(refresh && !refresh.disabled);refresh.click();await until(()=>text(ui).includes('分支不一致'),'mismatch warning');
    assert.doesNotMatch(text(ui),/wrong-version/);assert.match(region(ui).textContent,/PR #123/);
  });
  test(`${page}: a pending or failed new branch cannot present the last branch as its own`,async t=>{
    let fail=false;
    const ui=dashboard(t,page,{routes:{'branch-status':u=>{if(u.searchParams.get('branch')!=='older')return snapshot();if(fail)throw Error('fixture outage');return snapshot({branch:'older',backends:[],collection:{has_snapshot:false,refreshing:true}});}}});
    await until(()=>region(ui)?.textContent.includes('PR #123'));ui.change(select(ui),'older');
    await until(()=>region(ui).textContent.includes('首次采集'));
    assert.ok([...select(ui).options].some(o=>o.value===next));assert.doesNotMatch(text(ui),/0\.5\.18|PR #123/);
    assert.ok(metrics(ui).every(node=>node.textContent==='—'));
    fail=true;ui.poll(15000);await until(()=>text(ui).includes('fixture outage'));
    assert.equal(select(ui).value,'older');assert.doesNotMatch(text(ui),/0\.5\.18|PR #123/);
  });
}
test('monitor requests compact session cards and pauses polling while hidden',async t=>{
  const ui=dashboard(t,'index');
  await until(()=>ui.calls.some(c=>c.route==='codex-sessions'));
  const reads=()=>ui.calls.filter(c=>['codex-sessions','branch-status'].includes(c.route));
  const start=reads().length;
  Object.defineProperty(ui.document,'hidden',{configurable:true,value:true});
  ui.poll(3000);ui.poll(15000);ui.fire(ui.document,'visibilitychange');await turn();assert.equal(reads().length,start);
  Object.defineProperty(ui.document,'hidden',{configurable:true,value:false});ui.fire(ui.document,'visibilitychange');
  await until(()=>reads().length>=start+2);
  for(const c of reads()){assert.equal(c.url.searchParams.get('project'),'sglang'); if(c.route==='codex-sessions')assert.equal(c.url.searchParams.get('view'),'cards');}
});
