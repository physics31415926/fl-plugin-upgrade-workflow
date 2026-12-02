const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const root=path.join(__dirname,'..','integrations/dsh-plugin');
const host=fs.readFileSync(path.join(root,'index.js'),'utf8');
const client=fs.readFileSync(path.join(root,'client.js'),'utf8');

test('dev branch writes forward only validated dev branch names',()=>{
  const block=host.slice(host.indexOf("action === 'dev-branch-create' || action === 'dev-branch-enable-ci'"),host.indexOf("if (action === 'pin-pr')"));
  assert.match(block,/\^\\d\+\\\.\\d\+\\\.\\d\+-dev\$/);
  assert.match(block,/body = \{ source, target, sync, retire \}/);
  assert.match(block,/body = \{ branch \}/);
  assert.match(block,/SLOW_UPSTREAM_TIMEOUT_MS/);
});

test('the agent tool cannot create branches',()=>{
  const block=host.slice(host.indexOf("name: 'fl_upgrade_dashboard'"));
  assert.equal(block.slice(0,block.indexOf('handler')).includes('dev-branch-'),false);
});

test('both GitHub writes need a second click that states the effect',()=>{
  const card=client.slice(client.indexOf('function DevBranchCard('),client.indexOf('function RepoCard('));
  assert.match(card,/confirming === 'create'[\s\S]*devCreateConfirm\(source, target\)/);
  assert.match(card,/confirming === 'ci'[\s\S]*devEnableCiConfirm\(branch\)/);
  for(const key of ['devCreateConfirm','devEnableCiConfirm','devCiOff','devSetupPending'])
    assert.equal((client.match(new RegExp(`\\b${key}:`,'g'))||[]).length,2,key+' needs en and zh');
});
