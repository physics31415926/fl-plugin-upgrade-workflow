const test = require('node:test');
const assert = require('node:assert/strict');
const {dashboard,until,backend,snapshot} = require('./dashboard_fixture.cjs');
const pr = backend.pr.url;
const primary = {status:'passed',source:'pr_description',summary:'作者报告：模型 A eager 通过',pr_number:123,pr_url:pr};

test('explicit acceptance outranks historical records and stale raw evidence', async () => {
  const {effectiveGate,rawGateStatus,acceptanceResult} = await import('../web/react/project-model.mjs');
  for (const status of ['passed','partial','failed','pending','missing','reference','unknown']) {
    const item = {...backend,acceptance:{...primary,status},acceptance_records:[{status:'passed'}],gate:{status:'passed',latest_commit:'old'}};
    const before = JSON.stringify(item);
    assert.equal(effectiveGate(item,'current'),status);
    assert.equal(rawGateStatus(item,'current'),'stale');
    assert.equal(acceptanceResult(item,'current'),item.acceptance);
    assert.equal(JSON.stringify(item),before);
  }
});

test('private archives keep project and record identity; public readers only navigate to validated PRs', async () => {
  const {acceptanceUrl} = await import('../web/react/project-model.mjs');
  const base='https://dashboard.invalid/team/sglang';
  const record={...primary,archive_available:true,archive_url:'/api/acceptance-record?backend=cuda&record=fixture'};
  const archive=new URL(acceptanceUrl(record,false,'sglang',base));
  assert.equal(archive.href,'https://dashboard.invalid/team/api/acceptance-record?backend=cuda&record=fixture&project=sglang');
  assert.equal(acceptanceUrl(record,true,'sglang',base),pr);
  for(const archive_url of ['https://other.invalid/api/acceptance-record','https://user@dashboard.invalid/api/acceptance-record','/api/codex-sessions','javascript:void(0)']) {
    assert.equal(acceptanceUrl({...record,archive_url},false,'sglang',base),pr);
  }
  for(const pr_url of ['javascript:void(0)','http://github.com/a/b/pull/1','https://github.com.invalid/a/b/pull/1','https://user@github.com/a/b/pull/1','https://github.com/a/b/actions/runs/1']) {
    assert.equal(acceptanceUrl({...record,pr_url},true,'sglang',base),null);
  }
});

for (const page of ['overview','sglang']) {
  for (const count of [0,130]) test(`${page}: opening, reading and dismissing ${count?'capped':'empty'} acceptance rows`, async t => {
    const label = '<fixture-element> model A';
    const rows=Array.from({length:count},(_,i)=>({label:i?`model ${i}`:label,configuration:'eager',result:'1/1',status:'passed'}));
    const status=snapshot({backends:[{...backend,acceptance:{...primary,rows,rows_total:count,archive_available:true,archive_url:'/api/acceptance-record?record=private'},gate:{status:'passed',latest_commit:'stale-head',passed:1,total:1}}]});
    const ui=dashboard(t,page,{status,caps:{read_only:true}});
    const opener=await until(()=>ui.$('.acceptance-open'), 'rendered acceptance control');
    assert.match(opener.textContent,/通过/);
    opener.focus(); opener.click();
    const dialog=await until(()=>ui.$('dialog[open]'),'opened dialog');
    assert.match(dialog.textContent,/作者报告/);
    if(count){
      assert.equal(dialog.querySelectorAll('tbody tr').length,100);
      assert.match(dialog.querySelector('tbody tr').textContent,/<fixture-element> model A.*eager.*1\/1/);
      assert.equal(dialog.querySelector('fixture-element'),null);
      assert.match(dialog.textContent,/100 条\s*\/\s*共 130 条/);
    }else { assert.match(dialog.textContent,/暂无可识别的验收表格/); assert.equal(dialog.querySelector('table'),null); }
    assert.deepEqual([...dialog.querySelectorAll('a')].map(a=>a.href),[pr]);
    assert.ok(!ui.calls.some(c=>c.route==='acceptance-record'));
    ui.fire(dialog,'cancel');
    await until(()=>!ui.$('dialog[open]'),'dialog dismissed');
    assert.equal(ui.document.activeElement,opener);
  });
}
