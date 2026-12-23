const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const html = fs.readFileSync(path.join(__dirname, '../web/templates/overview.html'), 'utf8');
// Exercise the same snapshot model and export allowlist used by the React page.
const web=path.join(__dirname,'../web');
const frontend=require('node:module').createRequire(path.join(web,'package.json'));
const code=frontend('esbuild').buildSync({stdin:{contents:`export {createOverview} from './react/overview-model';export {exportAvailable} from './react/overview-data';`,resolveDir:web},bundle:true,write:false,globalName:'logic'}).outputFiles[0].text;
function harness({module=true}={}){
 const context={URL,AbortSignal,location:{href:'https://example.invalid/dashboard/'},fetch(){throw new Error('Export must not fetch or refresh');}},downloads=[];
 if(module)context.FLOverviewExport={download:(projects,options)=>downloads.push({projects,options})};vm.createContext(context);vm.runInContext(code,context);
 const model=context.logic.createOverview(()=>{});
 const card=(id,branch)=>{const c={project:{id,label:id,engine:id},branch,snapshot:null,busy:false,exportReadError:false};model.cards.set(id,c);return c;};
 const disabled=()=>![...model.cards.values()].some(context.logic.exportAvailable)||typeof context.FLOverviewExport?.download!=='function';
 return {context,model,disabled,card,downloads,click:model.download};
}
const snapshot=(branch,extra={})=>({branch,branches:[branch],head:'a'.repeat(40),observed_at:'2026-01-02T03:04:05Z',engine:'vllm',upstream_version:'0.28.0',
  collection:{has_snapshot:true,cached:true,stale:false,refreshing:false,error:null},
  backends:[{id:'cuda',label:'NVIDIA',pr:{number:12,title:'Adaptation',url:'https://github.com/example/plugin/pull/12'},integration:{status:'merged'},ci:{status:'passed'},acceptance:{status:'passed',source:'pr_description',summary:'验证通过',rows:[{label:'text',result:'passed'}]}}],...extra});

test('HTML export is visible with a relative module and waits for usable snapshots',()=>{
  assert.match(html,/<script src="assets\/overview-export\.js"><\/script>/);
  assert.match(html,/src="\/assets\/react\/overview.js"/);
  const h=harness(),a=h.card('vllm','next');
  assert.equal(h.disabled(),true);
  a.snapshot=snapshot('next');
  assert.equal(h.disabled(),false);
});
test('read-only export captures both selected branches with zero requests',()=>{
  const h=harness(),a=h.card('vllm','chosen-v'),b=h.card('sglang','chosen-s');
  a.snapshot=snapshot('chosen-v');
  b.snapshot=snapshot('chosen-s',{engine:'sglang',upstream_version:'0.5.18',read_only:true});
  h.click();assert.equal(h.downloads.length,1);
  const rows=h.downloads[0].projects;
  assert.deepEqual(Array.from(rows,p=>p.branch),['chosen-v','chosen-s']);
  assert.equal(rows[1].version,'0.5.18');assert.equal(rows[0].observed_at,'2026-01-02T03:04:05Z');
  assert.match(h.model.state.feedback,/已生成 HTML/);
});
test('branch changes cannot export the previous branch snapshot',()=>{
  const h=harness(),a=h.card('vllm','before'),b=h.card('sglang','stable');
  a.snapshot=snapshot('before');b.snapshot=snapshot('stable');
  a.branch='after';a.snapshot=null;h.click();
  assert.equal(h.downloads[0].projects[0].branch,'after');
  assert.equal(h.downloads[0].projects[0].unavailable,true);
  assert.equal(h.downloads[0].projects[0].backends,undefined);
  b.branch='also-loading';b.snapshot=null;h.click();
  assert.equal(h.downloads.length,1);assert.equal(h.disabled(),true);
});
test('cached and failed refresh states remain explicit without exporting diagnostics',()=>{
  const h=harness(),a=h.card('vllm','next');
  a.snapshot=snapshot('next',{collection:{has_snapshot:true,cached:true,stale:true,refreshing:true,error:'private diagnostic'}});
  a.exportReadError=true;h.click();
  const row=h.downloads[0].projects[0];assert.equal(row.stale,true);assert.equal(row.refreshing,true);assert.equal(row.hasError,true);
  assert.equal(JSON.stringify(row).includes('private'),false);
});
test('allowlisted report data never copies task, device or archive provenance',()=>{
  const h=harness(),a=h.card('vllm','next');const data=snapshot('next');
  data.sessions=[{message:'private-message'}];data.api_key='private-key';data.backends[0].acceptance.raw_body='private-body';
  data.backends[0].acceptance.archive_url='/api/private-archive';data.backends[0].acceptance.rows[0].provenance='private-provenance';
  data.backends[0].acceptance.description_blocks=[{type:'paragraph',text:'private-prose'},{type:'table',rows:[['case','result'],['test','passed']]}];
  a.snapshot=data;h.click();const output=JSON.stringify(h.downloads[0].projects);
  assert.doesNotMatch(output,/private-/);assert.match(output,/"type":"table"/);
});
test('export retains the overview stale-CI and acceptance fallback semantics',()=>{
  const h=harness(),a=h.card('vllm','next');const data=snapshot('next');
  data.backends[0].ci={status:'passed',scope:'branch',commit:'b'.repeat(40)};
  delete data.backends[0].acceptance;data.backends[0].gate={status:'missing'};data.backends[0].acceptance_records=[{status:'passed',summary:'recorded validation'}];
  a.snapshot=data;h.click();const backend=h.downloads[0].projects[0].backends[0];
  assert.equal(backend.ci,'stale');assert.equal(backend.acceptance.status,'passed');assert.equal(backend.acceptance.source,'local_record');
});
test('unavailable module and download failures show recoverable feedback',()=>{
  let h=harness({module:false}),a=h.card('vllm','next');a.snapshot=snapshot('next');
  assert.equal(h.disabled(),true);h.click();assert.equal(h.downloads.length,0);assert.match(h.model.state.feedback,/未完成/);
  h=harness();a=h.card('vllm','next');a.snapshot=snapshot('next');
  h.context.FLOverviewExport.download=()=>{throw new Error('private download error');};h.click();
  assert.match(h.model.state.feedback,/未完成/);assert.doesNotMatch(h.model.state.feedback,/private/);
});

test('aggregate network failure marks a retained export as an incomplete refresh',async()=>{
  const h=harness(),a=h.card('vllm','next');a.snapshot=snapshot('next');
  await h.model.update();h.click();assert.equal(h.downloads[0].projects[0].hasError,true);
  a.snapshot=snapshot('next');a.exportReadError=false;h.click();assert.equal(h.downloads[1].projects[0].hasError,false);
});
