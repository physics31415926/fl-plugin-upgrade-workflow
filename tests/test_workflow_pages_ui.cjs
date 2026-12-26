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
test('agent run detail follows new step reports on poll without reopening',async t=>{
  const agent={project_id:'example',run_id:'agent-1',executor:'harness',status:'running',steps:['环境准备','差异分析']};
  const ui=mount(t,'runs',{url:'https://test.invalid/runs',respond(){return {runs:[agent]};}});
  await until(()=>ui.$('#runs .text-button'));ui.$('#runs .text-button').click();
  await until(()=>ui.$('#detail-meta').textContent.includes('尚未上报当前步骤'));
  agent.step_progress={current:2,total:2,label:'差异分析'};ui.poll(2000);
  await until(()=>ui.$('#detail-meta').textContent.includes('第 2 步 / 共 2 步 · 差异分析'));
  assert.match(ui.$('#runs').textContent,/第 2 步 \/ 共 2 步/);
});
test('runs page exposes separate checkpoint buttons without opening run details',async t=>{
  const steps=['环境准备','版本基线','差异分析'];
  const checkpoints=steps.slice(0,2).map((label,i)=>({label,step:i+1,attempt:1,status:'reported',source:'agent',at:'2026-12-01T00:00:00Z',summary:'summary '+i,evidence:'fixture-evidence-'+i}));
  checkpoints.push({...checkpoints[0],source:'auto',status:'verified',reason:'测试结果与本次运行匹配'});
  const agent={project_id:'example',run_id:'agent-1',executor:'harness',status:'idle',steps,checkpoints};
  const ui=mount(t,'runs',{url:'https://test.invalid/runs',respond(){return {checkpoint_preview_enabled:true,runs:[agent]};}});
  await until(()=>ui.document.querySelectorAll('.checkpoint-buttons button').length===3);
  const buttons=[...ui.document.querySelectorAll('.checkpoint-buttons button')];
  assert.ok(buttons.every((b,i)=>b.textContent.includes(steps[i]) && !b.parentElement.closest('button')));
  assert.ok(buttons.every(b=>b.querySelector(':scope > .chip-dot') && b.querySelector(':scope > .chip-lbl')));
  assert.deepEqual(buttons.map(b=>!!b.querySelector(':scope > .step-link[aria-hidden=true]')),[true,true,false]);
  const states=buttons.map(b=>b.className);
  for(const [i,b] of buttons.entries()){
    b.click(); await until(()=>b.getAttribute('aria-expanded')==='true');
    assert.equal(ui.$('#detail-section').hidden,true);
    assert.equal(ui.document.querySelectorAll('.checkpoint-buttons [aria-expanded="true"]').length,1);
    assert.deepEqual(buttons.map(b=>b.className),states);
    if(i===0)assert.match(ui.$('.checkpoint-history').textContent,/自动核验.*核验原因：测试结果与本次运行匹配/);
    assert.equal(ui.$('.checkpoint-history').textContent.includes('env <probe_id> <40位提交SHA>。回归测试不能替代环境探针。'),i===0);
    if(i===1)assert.match(ui.$('.checkpoint-history').textContent,/本次尝试没有自动核验记录/);
    assert.equal(ui.$('.checkpoint-history').textContent.includes('只读复核'),i===1);
    for(let j=0;j<2;j++)assert.equal(ui.document.body.textContent.includes('fixture-evidence-'+j),j===i);
  }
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

test('review strategy is visible before reporting and independent AI passes have no confirmation form',async t=>{
  const steps=['差异分析','兼容适配','复现定位','后端适配','范围确认','新版本支持模型测试','回归验收'];
  const checkpoints=[{step:3,label:steps[2],attempt:1,status:'verified',source:'auto',review_method:'ai',reason:'已核对实测结果',summary:'fixture',evidence:'fixture'}];
  const agent={project_id:'example',run_id:'agent-1',executor:'harness',status:'idle',steps,checkpoints};
  const ui=mount(t,'runs',{url:'https://test.invalid/runs',respond(){return {checkpoint_review_enabled:true,runs:[agent]};}});
  await until(()=>ui.document.querySelectorAll('.checkpoint-buttons button').length===steps.length);
  const buttons=[...ui.document.querySelectorAll('.checkpoint-buttons button')];
  buttons.slice(0,4).forEach(b=>assert.match(b.textContent,/AI 辅助审核/));
  assert.match(buttons[4].textContent,/人工范围授权/);
  assert.match(buttons[5].textContent,/人工范围授权 \+ 自动核验/);
  assert.match(buttons[6].textContent,/自动核验/);
  buttons[2].click(); await until(()=>ui.$('.checkpoint-history'));
  const detail=ui.$('.checkpoint-history');
  assert.match(detail.textContent,/核验通过.*AI 辅助审核.*已核对实测结果/);
  assert.match(detail.textContent,/复现定位还需独立实测证据.*无需人工再次确认/);
  assert.equal(detail.querySelector('form'),null);
});
