import { createStore, shareJson } from './snapshot';

export function createFleet(redraw, passwordInput) {
const labels={cuda:'NVIDIA / 英伟达',rocm:'AMD / 超威半导体',ascend:'Ascend / 昇腾',enflame:'Enflame / 燧原',hygon:'Hygon / 海光',corex:'iluvatar / 天数智芯',kunlunxin:'Kunlunxin / 昆仑芯',metax:'MetaX / 沐曦',musa:'Moore Threads / 摩尔线程',sunrise:'Sunrise / 曦望',thead:'T-Head / 平头哥',tsingmicro:'Tsingmicro / 清微'};
const statusNames={pending:'等待采集',free:'整机空闲',partial:'部分可用',busy:'占用中',residual:'显存残留',unknown:'可用性待确认',down:'连接失败',cpu:'未识别加速设备',stale:'读数已过期'};
const cardStatusNames={free:'空闲',busy:'占用',residual:'显存残留',unknown:'可用性待确认',stale:'过期'};
const state={project:new URLSearchParams(location.search).get('project')||'',generation:0,revision:0,readable:false,allowed:false,canRefresh:false,refreshCooldownUntil:0,authExpired:false,loading:false,requesting:false,switching:false,data:null,receivedAt:0,selected:null,backend:'',status:'',machineSource:'ssh_config',jumpserverSettings:false};
const resourceRequests=new Set();
const jumpserver={data:null,loading:null,mutating:null,revision:0,dirty:false,filled:false,error:'',notice:'',uncertain:false,inventoryRecovery:null,awaitedUpdate:null,resourceQueued:false,waitingResources:false,resourceStarted:false};
const fields={url:'',username:'',sshHost:'',sshPort:'2222',identity:'',account:'',taskAccount:'',remember:false};
const view={error:'',sharedMode:'',sharedHidden:true,settingsOpen:false};
const times = createStore(new Map());
let displayed = null;
function render() {
  // Local actions, failures and source changes invalidate the last poll comparison.
  displayed = null;
  redraw();
}
const renderStatus=render, renderJumpserver=render;
const clearPassword=()=>{if(passwordInput.current)passwordInput.current.value='';};
function reasonText(value){return typeof value==='string'?value.trim().slice(0,240):'';}
function finite(value){return typeof value==='number'&&Number.isFinite(value);}
function number(value,digits=0){return finite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:digits}):'—';}
function percent(value){return finite(value)?number(value,1)+'%':'—';}
function memory(value){return finite(value)?number(value/1024,1)+' GiB':'—';}
function age(host){const stored=finite(host.age_seconds)?host.age_seconds:null;return stored===null?(host.updated_at?Math.max(0,(Date.now()-Date.parse(host.updated_at))/1000):null):stored+Math.max(0,(Date.now()-state.receivedAt)/1000);}
function stale(host){const seconds=age(host);return jumpserver.uncertain||host.stale===true||(finite(seconds)&&seconds>2*refreshInterval());}
function verdict(host){return host.verdict==='down'?'down':stale(host)?'stale':statusNames[host.verdict]?host.verdict:'unknown';}
function ageText(host){const value=age(host);if(!finite(value))return '尚未采集';if(value<60)return Math.floor(value)+' 秒前';if(value<3600)return Math.floor(value/60)+' 分钟前';return Math.floor(value/3600)+' 小时前';}
function checkedText(host,full=false){const stamp=Date.parse(host.checked_at||'');return Number.isFinite(stamp)?(full?new Date(stamp).toLocaleString('zh-CN',{hour12:false}):ageText({updated_at:host.checked_at})):'尚未检查';}
function cardState(card,old=false){if(old)return 'stale';if(card.residual===true)return 'residual';return card.busy===false?'free':card.busy===true?'busy':'unknown';}
function cardSymbol(card,old=false){return {free:'F',busy:'B',residual:'~'}[cardState(card,old)]||'?';}
function route(path,project=state.project){const url=new URL(path.replace(/^\/+/,''),location.href);if(project)url.searchParams.set('project',project);return url.href;}
function notify(message){view.error=message||'';}
function refreshInterval(){return Math.max(300,Number(state.data?.refresh_interval)||300);}
function refreshWait(){return Math.max(0,Math.ceil((state.refreshCooldownUntil-Date.now())/1000));}
function applyRefreshCooldown(data){const seconds=data?.public_refresh_retry_after;if(finite(seconds)&&seconds>=0&&seconds<=3600)state.refreshCooldownUntil=Date.now()+seconds*1000;}
function currentHosts(){return Array.isArray(state.data?.hosts)?state.data.hosts:[];}
function shownHosts(){return currentHosts().filter(host=>{
 const kind=verdict(host);if(state.backend&&host.backend!==state.backend)return false;if(state.status&&(state.status==='unknown'?!['unknown','pending','cpu'].includes(kind):state.status!==kind))return false;
 return true;
});}
function summarize(){const hosts=currentHosts(),fresh=hosts.filter(host=>!stale(host)),known=fresh.filter(host=>host.reachable===true);return {total:hosts.length,online:known.length,free:known.reduce((sum,host)=>sum+(finite(host.accel?.free)?host.accel.free:0),0),freeHosts:known.filter(host=>host.verdict==='free').length,residual:known.reduce((sum,host)=>sum+(finite(host.accel?.residual)?host.accel.residual:0),0),sampled:fresh.some(host=>!!host.updated_at)};}
function memoryText(host){const cards=host.accel?.cards||[],total=cards.filter(card=>finite(card.mem_total)),used=cards.filter(card=>finite(card.mem_used));if(!cards.length)return '—';const part=total.length!==cards.length||used.length!==cards.length;return (used.length?memory(used.reduce((s,c)=>s+c.mem_used,0)):'—')+' / '+(total.length?memory(total.reduce((s,c)=>s+c.mem_total,0)):'—')+(part?'（部分）':'');}
async function request(path,body,project=state.project){const options={credentials:'same-origin',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json'}};if(body!==undefined)Object.assign(options,{method:'POST',body:JSON.stringify(body)});const response=await fetch(route(path,project),options);let data;try{data=await response.json();}catch(_){throw new Error('服务返回了无法读取的响应。');}if(!response.ok){const error=new Error(typeof data.error==='string'?data.error:'资源采集暂不可用');error.status=response.status;throw error;}return data;}
function failure(error){if(error.status===401||error.status===403){state.allowed=false;state.canRefresh=false;state.refreshCooldownUntil=0;state.jumpserverSettings=false;state.authExpired=true;state.data=null;state.selected=null;jumpserver.data=null;jumpserver.inventoryRecovery=null;jumpserver.resourceQueued=false;jumpserver.waitingResources=false;clearPassword();view.sharedMode='只读访问';view.sharedHidden=false;notify('管理授权已失效，正在切换为只读查看；管理操作需重新打开有效分享链接。');}else notify(error.message||'设备资源暂不可用，请稍后重试。');render();}
function accept(data,{snapshotRead=false}={}){
 if(data.project_id&&data.project_id!==state.project)throw new Error('返回的设备不属于当前仓库，请重新刷新。');
 const downgraded=data.read_only===true&&state.allowed;
 if(data.read_only===true){state.allowed=false;state.jumpserverSettings=false;jumpserver.data=null;jumpserver.inventoryRecovery=null;jumpserver.resourceQueued=false;jumpserver.waitingResources=false;jumpserver.uncertain=false;clearPassword();}
 if(Object.prototype.hasOwnProperty.call(data,'device_refresh'))state.canRefresh=state.readable&&data.device_refresh===true;
 else if(downgraded)state.canRefresh=false;
 if(!state.allowed){view.sharedMode=state.canRefresh?'资源可刷新 · 任务只读':'只读访问';view.sharedHidden=false;}
 applyRefreshCooldown(data);state.data=data;state.receivedAt=Date.now();
 if(jumpserver.waitingResources&&jumpserver.resourceStarted&&!data.refreshing){if(!data.error){jumpserver.waitingResources=false;jumpserver.uncertain=false;jumpserver.notice='机器列表和资源读数已更新。';}else jumpserver.resourceStarted=false;}
 if(snapshotRead&&jumpserver.inventoryRecovery==='readings'&&!data.error&&!jumpserver.mutating&&!jumpserver.resourceQueued&&!jumpserver.waitingResources&&jumpserver.awaitedUpdate===null){
  jumpserver.inventoryRecovery=null;jumpserver.uncertain=false;jumpserver.notice='';
 }
 notify(data.error||'');
 // age_seconds advances even when the readings have not changed. Publish the
 // labels separately, but keep expiry in the page snapshot for filters and totals.
 const timeLabels = new Map();
 const hosts = currentHosts().map(host => {
   timeLabels.set(host.id, { age: ageText(host), checked: checkedText(host) });
   const { age_seconds, ...reading } = host;
   return { ...reading, expired: stale(host) };
 });
 const next = shareJson(displayed, {
   data: { ...data, hosts }, allowed: state.allowed, canRefresh: state.canRefresh,
   wait: refreshWait(), uncertain: jumpserver.uncertain, notice: jumpserver.notice,
 });
 if (next !== displayed) {
   displayed = next;
   redraw();
 }
 times.set(timeLabels);
}
async function readSnapshot(){if(!state.readable||state.loading||state.requesting||state.switching)return;const generation=state.generation,revision=state.revision,project=state.project;state.loading=true;try{const data=await request('/api/devices',undefined,project);if(generation===state.generation&&revision===state.revision)accept(data,{snapshotRead:true});}catch(error){if(generation===state.generation&&revision===state.revision)failure(error);}finally{if(generation===state.generation)state.loading=false;}}
async function refreshResources(){if(!state.canRefresh||refreshWait()>0||state.requesting||state.switching||state.data?.refreshing||resourceRequests.has(state.project)||jumpserver.mutating||jumpserver.data?.refreshing)return;const generation=state.generation,project=state.project;state.revision++;state.requesting=true;resourceRequests.add(project);renderStatus();try{const data=await request('/api/devices/refresh',{},project);if(generation===state.generation){if(jumpserver.waitingResources)jumpserver.resourceStarted=true;accept(data);}}catch(error){if(generation===state.generation)failure(error);}finally{resourceRequests.delete(project);if(generation===state.generation)state.requesting=false;renderStatus();}}
async function tick(foreground=false){
 if(document.hidden||state.switching||!state.readable)return;
 if(foreground||jumpserver.data?.refreshing||jumpserver.inventoryRecovery==='inventory')await readJumpserver();
 await readSnapshot();
 if(jumpserver.resourceQueued)await refreshSyncedResources();
}
async function selectProject(project){
 const generation=++state.generation;state.project=project;state.revision++;state.allowed=false;state.canRefresh=false;state.refreshCooldownUntil=0;state.readable=false;state.jumpserverSettings=false;state.authExpired=false;state.loading=false;state.requesting=false;state.switching=true;state.data=null;state.selected=null;jumpserver.revision++;jumpserver.loading=null;jumpserver.data=null;jumpserver.filled=false;jumpserver.dirty=false;jumpserver.error='';jumpserver.notice='';jumpserver.uncertain=false;jumpserver.inventoryRecovery=null;jumpserver.awaitedUpdate=null;jumpserver.resourceQueued=false;jumpserver.waitingResources=false;clearPassword();notify('');render();
 try{const capabilities=await request('/api/capabilities',undefined,project);if(generation!==state.generation)return;state.publicWorkflow=capabilities.public_workflow===true;state.readable=capabilities.devices===true;state.allowed=state.readable&&capabilities.read_only!==true;state.canRefresh=state.readable&&(Object.prototype.hasOwnProperty.call(capabilities,'device_refresh')?capabilities.device_refresh===true:state.allowed);state.machineSource=capabilities.machine_source==='jumpserver'?'jumpserver':'ssh_config';state.jumpserverSettings=capabilities.jumpserver_settings===true;view.sharedMode=state.allowed?'分享管理权限':state.canRefresh?'资源可刷新 · 任务只读':'只读访问';view.sharedHidden=state.allowed&&capabilities.shared_access!==true;if(!state.readable){notify('设备资源服务尚未配置，请联系管理员。');return;}const data=await request('/api/devices',undefined,project);if(generation!==state.generation)return;accept(data);await readJumpserver(true);}
 catch(error){if(generation===state.generation)failure(error);}
 finally{if(generation===state.generation){state.switching=false;render();}}
 if(generation===state.generation&&state.allowed&&!document.hidden){
  const saved=jumpserver.data;
  if(state.jumpserverSettings&&saved?.enabled&&saved.password_saved===true&&saved.can_refresh===true&&!saved.authenticated&&!saved.refreshing){await jumpserverAction('refresh');if(generation!==state.generation)return;}
  if(jumpserver.resourceQueued)await refreshSyncedResources();
 }
}
function hasJumpserverCredential(data=jumpserver.data){return data?.can_refresh===true||data?.authenticated===true;}
function jumpserverConnectionFields(){return {ssh_host:fields.sshHost.trim(),ssh_port:Number(fields.sshPort||2222),identity_file:fields.identity.trim(),default_account:fields.account,task_account:fields.taskAccount};}
function jumpserverFields(){return {base_url:fields.url.trim(),username:fields.username.trim(),...jumpserverConnectionFields()};}
function jumpserverAssets(data){return (Array.isArray(data?.assets)?data.assets:[]).filter(asset=>asset&&asset.is_active!==false&&asset.ssh_supported!==false);}
function assetAccounts(asset){return [...new Set((Array.isArray(asset.accounts)?asset.accounts:[]).filter(value=>typeof value==='string'&&/^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,99}$/.test(value)))];}
function accountChoices(data){const counts=new Map();for(const asset of jumpserverAssets(data))for(const account of assetAccounts(asset))counts.set(account,(counts.get(account)||0)+1);return [...counts].sort((a,b)=>a[0].localeCompare(b[0],'en'));}
function needsAccountSelection(data){return jumpserverAssets(data).some(asset=>{const accounts=assetAccounts(asset);return accounts.length>1&&(!accounts.includes(data.default_account)||!accounts.includes(data.task_account||data.default_account));});}
function fillJumpserver(data){
 const choices=new Set(accountChoices(data).map(([name])=>name));
 if(!jumpserver.filled){Object.assign(fields,{url:data.base_url||'',username:data.username||'',sshHost:data.ssh_host||'',sshPort:String(data.ssh_port||2222),identity:data.identity_file||'',account:data.default_account||'',taskAccount:data.task_account||''});jumpserver.filled=true;}
 if(!choices.has(fields.account))fields.account=''; if(!choices.has(fields.taskAccount))fields.taskAccount='';
 if(!data.can_remember_password||hasJumpserverCredential(data))fields.remember=false;
 if(hasJumpserverCredential(data))clearPassword();
}
function acceptJumpserver(data,{baseline,initial=false,sourceChanged=false}={}){
 if(!data||typeof data!=='object'||typeof data.enabled!=='boolean')throw new Error('未收到有效的 JumpServer 状态，请重试。');
 jumpserver.data=data;state.machineSource=data.enabled?'jumpserver':'ssh_config';fillJumpserver(data);
 if(initial)view.settingsOpen=!hasJumpserverCredential(data)||needsAccountSelection(data);
 if(data.refreshing){
  if(sourceChanged)jumpserver.awaitedUpdate=baseline;
  if(jumpserver.inventoryRecovery)jumpserver.inventoryRecovery='inventory';
 }
 else if(data.error){jumpserver.error=String(data.error);jumpserver.uncertain=true;jumpserver.inventoryRecovery='inventory';jumpserver.awaitedUpdate=null;}
 else if(sourceChanged||(jumpserver.awaitedUpdate!==null&&data.updated_at&&data.updated_at!==jumpserver.awaitedUpdate)){
  jumpserver.error='';jumpserver.awaitedUpdate=null;jumpserver.uncertain=true;jumpserver.resourceQueued=true;jumpserver.notice='机器列表已同步，正在更新资源读数…';
 }else if(!data.refreshing&&jumpserver.awaitedUpdate!==null){jumpserver.awaitedUpdate=null;jumpserver.notice='未收到新的机器列表，已保留历史记录。';}
 else if(jumpserver.inventoryRecovery==='inventory'&&(!data.enabled||data.authenticated)){
  // Discard device reads started before the recovered inventory was confirmed.
  state.revision++;jumpserver.inventoryRecovery='readings';jumpserver.error='';jumpserver.notice='机器来源已恢复，正在确认资源读数…';
 }
 render();
}
function jumpserverFailure(error){
 if(error.status===401||error.status===403){failure(error);return;}
 jumpserver.error=(error.message||'JumpServer 暂不可用，请稍后重试。')+' 历史记录已保留，当前可用性待确认。';jumpserver.uncertain=true;jumpserver.resourceQueued=false;render();
}
async function readJumpserver(initial=false){
 if(!state.allowed||!state.jumpserverSettings||jumpserver.loading||jumpserver.mutating||(!initial&&state.switching))return;
 const operation={generation:state.generation,revision:jumpserver.revision};jumpserver.loading=operation;
 try{const data=await request('/api/jumpserver',undefined,state.project);if(operation.generation===state.generation&&operation.revision===jumpserver.revision)acceptJumpserver(data,{initial});}
 catch(error){if(operation.generation===state.generation&&operation.revision===jumpserver.revision){jumpserver.inventoryRecovery='inventory';jumpserverFailure(error);}}
 finally{if(jumpserver.loading===operation)jumpserver.loading=null;}
}
async function refreshSyncedResources(){
 if(!jumpserver.resourceQueued||(jumpserver.data?.enabled&&!jumpserver.data?.authenticated)||document.hidden||!state.allowed||state.switching||state.requesting||state.data?.refreshing||jumpserver.mutating||jumpserver.data?.refreshing)return;
 jumpserver.resourceQueued=false;jumpserver.waitingResources=true;jumpserver.resourceStarted=false;await refreshResources();
}
async function jumpserverAction(kind,body={}){
 if(!state.allowed||!state.jumpserverSettings||state.switching||jumpserver.mutating||jumpserver.data?.refreshing)return;
 const operation={generation:state.generation,kind},baseline=jumpserver.data?.updated_at??'';jumpserver.mutating=operation;jumpserver.revision++;jumpserver.inventoryRecovery=null;jumpserver.error='';jumpserver.notice='';jumpserver.uncertain=true;
 if(kind==='login'||kind==='refresh')jumpserver.awaitedUpdate=baseline;
 render();
 try{
  const promise=request('/api/jumpserver/'+kind,body,state.project);delete body.password;
  const data=await promise;if(operation.generation!==state.generation)return;
  if(kind==='settings')jumpserver.dirty=false;
  acceptJumpserver(data,{baseline,sourceChanged:kind==='settings'});
  if(kind==='login'&&data.authenticated){view.settingsOpen=needsAccountSelection(data);jumpserver.dirty=false;}
  if(kind==='logout'){jumpserver.awaitedUpdate=null;jumpserver.resourceQueued=false;jumpserver.uncertain=data.enabled===true;jumpserver.notice=data.enabled?'已退出平台登录并清除保存的凭据和密码，保留历史机器记录；请重新登录后同步。':'已退出平台登录并清除保存的凭据和密码，设备继续使用本机 SSH 配置。';clearPassword();fields.remember=false;view.settingsOpen=true;}
 }catch(error){if(operation.generation===state.generation)jumpserverFailure(error);}
 finally{
  delete body.password;if(jumpserver.mutating===operation)jumpserver.mutating=null;
  if(operation.generation!==state.generation&&state.allowed){
   if(kind==='login'||kind==='refresh')jumpserver.awaitedUpdate=baseline;
   if(kind==='settings'){jumpserver.resourceQueued=true;jumpserver.uncertain=true;}
   if(!state.switching)await readJumpserver(true);
  }
  render();await refreshSyncedResources();
 }
}
async function loginJumpserver(event){
 event?.preventDefault();if(!state.allowed||!state.jumpserverSettings||hasJumpserverCredential()||jumpserver.mutating||jumpserver.data?.refreshing||state.switching)return;
 const body=jumpserverFields();body.remember_password=jumpserver.data?.can_remember_password===true&&fields.remember===true;body.password=passwordInput.current?.value;clearPassword();
 if(!body.base_url||!body.username||!body.password){delete body.password;jumpserver.error='请填写平台地址、用户名和密码。';renderJumpserver();return;}
 await jumpserverAction('login',body);
}

async function saveJumpserverSettings(event){
 event?.preventDefault();if(!state.allowed||!state.jumpserverSettings||!hasJumpserverCredential()||jumpserver.mutating||jumpserver.data?.refreshing||state.switching)return;
 const body=jumpserverConnectionFields(),authorized=new Set(accountChoices(jumpserver.data).map(([name])=>name));
 if([body.default_account,body.task_account].some(account=>account&&!authorized.has(account))){jumpserver.error='请选择平台当前授权的设备账号。';renderJumpserver();return;}
 await jumpserverAction('settings',body);
 if(!jumpserver.error&&jumpserver.data?.enabled&&!jumpserver.data.authenticated&&hasJumpserverCredential())await jumpserverAction('refresh');
}
async function resumeJumpserver(){
 if(!state.allowed||!state.jumpserverSettings||!hasJumpserverCredential()||jumpserver.data?.enabled||jumpserver.mutating||jumpserver.data?.refreshing||state.switching)return;
 await jumpserverAction('settings',{enabled:true});
 if(!jumpserver.error&&jumpserver.data?.enabled&&hasJumpserverCredential())await jumpserverAction('refresh');
}

async function initialize(){
 try{const data=await request('/api/projects',undefined,'');const projects=Array.isArray(data.projects)?data.projects:[];if(!projects.length)throw new Error('尚未配置监控仓库。');if(!projects.some(item=>item.id===state.project))state.project=projects[0].id;await selectProject(state.project);}catch(error){failure(error);}
}
function choose(key,value){fields[key]=value;jumpserver.dirty=true;redraw();}
function dispose(){state.generation++;state.readable=false;state.allowed=false;state.jumpserverSettings=false;clearPassword();}
return {state,jumpserver,fields,view,times,dispose,choose,render,hasJumpserverCredential,accountChoices,jumpserverAssets,assetAccounts,labels,statusNames,cardStatusNames,number,finite,percent,memory,age,stale,verdict,cardState,cardSymbol,shownHosts,currentHosts,summarize,memoryText,reasonText,ageText,checkedText,refreshInterval,refreshWait,resourceRequests,readSnapshot,refreshResources,tick,selectProject,initialize,readJumpserver,jumpserverAction,loginJumpserver,acceptJumpserver,refreshSyncedResources,saveJumpserverSettings,resumeJumpserver};
}
