const assert=require('node:assert/strict');
const test=require('node:test');
const {mount,until}=require('./dashboard_fixture.cjs');

const lane={kind:'cuda',name:'cuda',status:'passed',attempts:[{number:1,commands:[{label:'adapt',status:'passed'}],tests:{smoke:{status:'passed',evidence:{executed:3,passed:3}}}}]};
const run={project_id:'example',label:'Example',configured:true,status:'running',phase:'cuda_test',platforms:{cuda:lane},run_id:'run-1'};
test('run details preserve project-scoped logs, evidence and counts',async t=>{
  const ui=mount(t,'runs',{url:'https://test.invalid/runs',respond(route,url){
    if(route==='workflow-runs')return {runs:[run]};
    assert.equal(route,'logs');assert.equal(url.searchParams.get('project'),'example');assert.equal(url.searchParams.get('attempt'),'1');return {logs:[{label:'smoke',lines:['fixture output']}]};
  }});
  await until(()=>ui.$('#runs button'));assert.equal(ui.$('#count-running').textContent,'1');ui.$('#runs button').click();
  await until(()=>ui.$('#detail-platforms button'));assert.match(ui.$('#detail-platforms').textContent,/执行 3 · 通过 3/);ui.$('#detail-platforms button').click();
  await until(()=>ui.$('#detail-log').textContent.includes('fixture output'));
});
test('workflow polls and uses the scoped POST controls without changing project',async t=>{
  let status='running';const ui=mount(t,'workflow',{url:'https://test.invalid/workflow?project=example',respond(route,url,opts){
    assert.equal(url.searchParams.get('project'),'example');
    if(route==='pause'){assert.equal(opts.method,'POST');assert.equal(opts.body,'{}');status='paused';return {};}
    assert.equal(route,'status');return {...run,status};
  }});
  await until(()=>ui.$('#status')?.textContent==='运行中');assert.equal(ui.$('#start').disabled,true);ui.$('#pause').click();
  await until(()=>ui.$('#status').textContent==='已暂停');assert.equal(ui.$('#resume').disabled,false);
  status='passed';ui.poll(2000);await until(()=>ui.$('#status').textContent==='通过');assert.equal(ui.$('#resume').disabled,true);
});
