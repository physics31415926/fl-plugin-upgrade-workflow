const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');
const {dashboard,until,deferred}=require('./dashboard_fixture.cjs');

test('legacy creation links replace the current location without loading task data',()=>{
  const source=readFileSync(require.resolve('../web/assets/react/tasks.js'),'utf8');
  for(const path of ['tasks','tasks.html']){
    const href=`https://example.invalid/team/${path}?project=sglang&profile=device#new-task`;
    let redirect;const location={href,search:new URL(href).search,replace:url=>redirect=url};
    runInNewContext(source,{location,URL,URLSearchParams,performance,setTimeout,clearTimeout});
    assert.equal(redirect,'https://example.invalid/team/sessions?project=sglang');
  }
});
test('the shipped session deep link opens its record without a visible list or creation form',async t=>{
  const id='b'.repeat(32),name='Existing task';
  const ui=dashboard(t,'tasks',{url:'https://example.invalid/tasks?session='+id+'#new-task',tasks:[{id,name,provider:'codex',status:'completed',backend:'cuda',branch:'main'}]});
  await until(()=>ui.$('#detail-title')?.textContent===name);
  assert.equal(ui.$('#session-detail').hidden,false);
  assert.ok(ui.$('#session-list').closest('[hidden]'));assert.ok(ui.$('#new-task').closest('[hidden]'));
  assert.doesNotMatch(ui.document.body.textContent,/任务工作台/);
});

test('historical session detail rechecks deletion, ignores stale polling, and restores without launching',async t=>{
  const id='a'.repeat(32),base='codex-sessions/'+id;
  let record={id,provider:'codex',name:'原任务',status:'completed',backend:'cuda',branch:'main'},removed=null,oldRead=null;
  const ui=dashboard(t,'tasks',{url:'https://fixture.invalid/tasks?project=sglang&session='+id,routes:{
    'codex-sessions':()=>oldRead?oldRead.promise:{sessions:removed?[]:[record],deleted_sessions:removed?[removed]:[]},
    [base+'/delete']:()=>removed={...record,deleted_at:'2026-01-02T00:00:00Z'},[base+'/restore']:()=>{removed=null;return record;}
  }});
  await until(()=>ui.$('#detail-title')?.textContent===record.name);
  ui.$('#delete-session').click();assert.ok(ui.$('#delete-dialog').open);ui.$('#cancel-delete').click();
  ui.$('#delete-session').click();record={...record,status:'running'};ui.poll(3000);
  await until(()=>ui.$('#detail-status').textContent.includes('执行中'));ui.$('#confirm-delete').click();assert.equal(removed,null);
  record={...record,status:'completed'};ui.poll(3000);await until(()=>!ui.$('#delete-session').disabled);
  const reads=()=>ui.calls.filter(c=>c.route==='codex-sessions').length,before=reads();
  oldRead=deferred();ui.poll(3000);await until(()=>reads()>before);
  ui.$('#delete-session').click();ui.$('#confirm-delete').click();await until(()=>removed);
  const late=oldRead;oldRead=null;late.resolve({sessions:[record]});
  await until(()=>reads()>=before+2&&!ui.$('#deleted-task-detail').hidden&&!ui.$('#restore-session').disabled);
  ui.$('#restore-session').click();await until(()=>!ui.$('#session-detail').hidden&&!ui.$('#delete-session').disabled);
  assert.equal(ui.$('#detail-title').textContent,record.name);
  const writes=ui.calls.filter(c=>c.opts.method==='POST');assert.deepEqual(writes.map(c=>c.route),[base+'/delete',base+'/restore']);
  for(const c of writes){assert.equal(c.url.searchParams.get('project'),'sglang');assert.deepEqual(JSON.parse(c.opts.body),{});}
});
