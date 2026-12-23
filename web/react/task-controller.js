export function mountTaskController(setTaskList) {
  const $ = id => document.getElementById(id);
  const API = '/api/codex-sessions';
  let projectId = new URLSearchParams(location.search).get('project');
  function projectUrl(path) {
    const url = new URL(path, location.href);
    if (projectId) url.searchParams.set('project', projectId);
    return url.href;
  }
  function monitorUrl(branch, session) {
    const url = new URL(projectId ? '/monitor' : '/', location.href);
    url.searchParams.set('branch', branch);
    if (projectId) url.searchParams.set('project', projectId);
    if (session) url.searchParams.set('session', session);
    return url.href;
  }
  const labels = {cuda:'NVIDIA / 英伟达',ascend:'Ascend / 昇腾',metax:'MetaX / 沐曦',corex:'iluvatar / 天数智芯',hygon:'Hygon / 海光',musa:'Moore Threads / 摩尔线程',enflame:'Enflame / 燧原',kunlunxin:'Kunlunxin / 昆仑芯',thead:'T-Head / 平头哥',tsingmicro:'Tsingmicro / 清微',sunrise:'Sunrise / 曦望'};
    const statuses = {prepared:'待启动',starting:'正在启动',running:'执行中',waiting_approval:'等待授权',waiting_input:'等待回答',interrupting:'正在中断',completed:'本轮已结束',interrupted:'已中断',failed:'本轮异常',disconnected:'连接中断'};
    const state = {sessions:[],deletedSessions:[],view:"active",search:"",statusFilter:"",agentFilter:"",deleteTarget:null,selectionRevision:0,sessionRevision:0,refreshPromise:null,profiles:[],taskDevices:null,profileRenderPending:false,policies:{},selected:null,showHistory:false,available:false,fetching:false,pendingKey:'',eventsKey:'',profileKey:'',listKey:'',actionBusy:false,creating:false,checking:false,checkedKey:'',providers:{},agentSettings:null,settingsInitialized:false,settingsBusy:false,flagscaleSettingsInitialized:false,flagscaleSettingsBusy:false,readOnly:false,loadingBranches:false,branchEdited:false,sshSync:null,sshSyncBusy:false,sshSyncManual:null,profileRevision:0,machineSource:'ssh_config',jumpserverSettings:false,jumpserverSync:null,machineSourceRevision:0,jumpserverPoll:false};

  const orderedBackends=Object.keys(labels).sort((a,b)=>a==='cuda'?-1:b==='cuda'?1:labels[a].toLowerCase().localeCompare(labels[b].toLowerCase(),'en'));
  for(const backend of orderedBackends){const option=document.querySelector('#backend option[value="'+backend+'"]');if(option)$('backend').append(option);}
  function providerName(provider){return {claude:'Claude Code',flagscale:'FlagScale Agent'}[provider]||'Codex';}
  function providerAvailable(provider=$('agent-provider').value){
    const info=state.providers[provider];
    if(!info)return provider==='codex'&&state.available;
    return info.available===true&&!info.error&&(provider!=='codex'||info.authenticated!==false)&&(!['claude','flagscale'].includes(provider)||!!info.configured);
  }
  function claudeDenied(session){return session?.provider==='claude'&&session.status==='waiting_input'&&Array.isArray(session.claude_permission_denials)&&session.claude_permission_denials.length>0;}
  function renderProviderSettings(settings,force=false){
    if(!settings||typeof settings!=='object')return;
    if(settings.provider==='flagscale'){renderFlagscaleSettings(settings,force);return;}
    state.agentSettings=settings;
    $('claude-key-state').textContent=settings.configured?'Key 已在本机加密保存。留空保留；不会回填。':'尚未配置 Key。保存后才可创建 Claude 任务。';
    if(!state.settingsInitialized||force){
      $('claude-base-url').value=settings.base_url||'https://api.anthropic.com';
      $('claude-model').value=settings.model||'sonnet';
      $('claude-permission-mode').value=['acceptEdits','dontAsk'].includes(settings.permission_mode)?settings.permission_mode:'acceptEdits';
      $('claude-allowed-tools').value=Array.isArray(settings.allowed_tools)?settings.allowed_tools.join('\n'):'Read\nEdit\nWrite\nGlob\nGrep';
      $('claude-max-turns').value=settings.max_turns||80;state.settingsInitialized=true;
    }
  }
  function renderFlagscaleSettings(settings,force=false) {
    if (!settings || typeof settings !== 'object') return;
    (state.agentSettingsByProvider ||= {}).flagscale = settings;
    $('flagscale-key-state').textContent = settings.configured ? 'Key 已在本机加密保存。留空保留；不会回填。' : '尚未配置 Key。保存后才可创建 FlagScale Agent 任务。';
    if (!state.flagscaleSettingsInitialized || force) {
      $('flagscale-llm-provider').value = ['anthropic','openai'].includes(settings.llm_provider) ? settings.llm_provider : 'anthropic';
      $('flagscale-base-url').value = settings.base_url || '';$('flagscale-model').value = settings.model || '';
      for (const name of ['max_iterations','max_continuations','max_output_tokens','thinking_budget','time_budget_sec']) $('flagscale-'+name.replaceAll('_','-')).value = settings[name] ?? '';
      $('flagscale-python-path').value = settings.python_path || '';$('flagscale-agent-path').value = settings.agent_path || '';
      state.flagscaleSettingsInitialized = true;
    }
  }
  async function saveFlagscaleSettings(deleteKey=false) {
    if (state.readOnly || state.flagscaleSettingsBusy) return;
    state.flagscaleSettingsBusy = true;$('save-flagscale-settings').disabled = true;$('delete-flagscale-key').disabled = true;
    try {
      const body = {provider:'flagscale',base_url:$('flagscale-base-url').value.trim(),model:$('flagscale-model').value.trim(),llm_provider:$('flagscale-llm-provider').value};
      const pythonPath = $('flagscale-python-path').value.trim(), agentPath = $('flagscale-agent-path').value.trim();
      if (pythonPath.length > 1000 || agentPath.length > 1000) throw new Error('本地路径过长，请填写不超过 1000 字符的路径。');
      body.python_path = pythonPath;body.agent_path = agentPath;
      for (const name of ['max_iterations','max_continuations','max_output_tokens','thinking_budget','time_budget_sec']) {
        const text = $('flagscale-'+name.replaceAll('_','-')).value, value = Number(text);
        const ranges = {max_iterations:[1,5000],max_continuations:[0,1000],max_output_tokens:[1,131072],thinking_budget:[0,131071],time_budget_sec:[0,604800]}, [minimum,maximum] = ranges[name];
        if (!String(text).trim() || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('请填写有效范围内的整数执行预算。');
        body[name] = value;
      }
      if (body.thinking_budget && (body.llm_provider !== 'anthropic' || body.thinking_budget < 1024 || body.thinking_budget >= body.max_output_tokens)) throw new Error('思考预算须使用 Anthropic，且至少为 1024 并小于最大输出 tokens。');
      if (deleteKey) body.delete_api_key = true;else if ($('flagscale-api-key').value) body.api_key = $('flagscale-api-key').value;
      const result = await post('/api/agent-settings',body);renderFlagscaleSettings(result.settings || result,true);
      notice('flagscale-settings-notice',deleteKey ? '本机 Key 已移除。' : '本机配置已保存；尚未调用 API 或验证 Key。');await refresh(true);
    } catch (error) {notice('flagscale-settings-notice',error.message,true);}
    finally {$('flagscale-api-key').value = '';state.flagscaleSettingsBusy = false;$('save-flagscale-settings').disabled = false;$('delete-flagscale-key').disabled = false;checkButtons();}
  }
  function providerChanged(){
    const provider=$('agent-provider').value; $('claude-settings-panel').hidden=state.readOnly||provider!=='claude';$('flagscale-settings-panel').hidden=state.readOnly||provider!=='flagscale';
    $('provider-hint').textContent=provider==='flagscale'?'跟进继续使用同一工作目录；执行中请等待本轮结束或先中断。':provider==='claude'?'使用本机 Claude CLI 与已配置 API。执行中请等待本轮结束或中断后跟进。':'已有任务继续使用创建时选择的 agent。';
    const settings=provider==='claude'?state.agentSettings:state.agentSettingsByProvider?.flagscale;
    const panel=$(provider==='claude'?'claude-settings-panel':'flagscale-settings-panel');
    if(!state.readOnly&&['claude','flagscale'].includes(provider)&&!settings?.configured)panel.open=true;
    renderHealth(null);checkButtons();
  }
  async function saveClaudeSettings(deleteKey=false){
    if(state.readOnly||state.settingsBusy)return;state.settingsBusy=true;$('save-claude-settings').disabled=true;$('delete-claude-key').disabled=true;
    try{
      const maxTurns=Number($('claude-max-turns').value);
      if(!Number.isInteger(maxTurns)||maxTurns<1||maxTurns>500)throw new Error('最大 Agent 步数需要1到500的整数。');
      const body={provider:'claude',base_url:$('claude-base-url').value.trim(),model:$('claude-model').value.trim(),permission_mode:$('claude-permission-mode').value,allowed_tools:$('claude-allowed-tools').value.split('\n').map(value=>value.trim()).filter(Boolean),max_turns:maxTurns};
      if(deleteKey)body.delete_api_key=true;else if($('claude-api-key').value)body.api_key=$('claude-api-key').value;
      const result=await post('/api/agent-settings',body);renderProviderSettings(result.settings||result,true);
      notice('claude-settings-notice',deleteKey?'本机 Key 已移除。':'本机配置已保存；尚未调用 API 或验证 Key。');
      await refresh(true);
    }catch(error){notice('claude-settings-notice',error.message,true);}
    finally{$('claude-api-key').value='';state.settingsBusy=false;$('save-claude-settings').disabled=false;$('delete-claude-key').disabled=false;checkButtons();}
  }
  $('agent-provider').addEventListener('change',providerChanged);
  $('save-claude-settings').addEventListener('click',()=>saveClaudeSettings());
  $('delete-claude-key').addEventListener('click',()=>saveClaudeSettings(true));
  $('save-flagscale-settings').addEventListener('click',()=>saveFlagscaleSettings());
  $('delete-flagscale-key').addEventListener('click',()=>saveFlagscaleSettings(true));
  const params = new URLSearchParams(location.search);
  const requestedProfile = (params.get('profile') || '').slice(0,128);
  let profileLinkHandled = false;
  const selectionTarget={session:params.get('session')||null,branch:params.get('branch')||(params.get('backend')?$('branch').value:null),backend:params.get('backend')||null};
  state.selected=selectionTarget.session;
  if (params.get('branch')) $('branch').value = params.get('branch');
  if (params.get('backend') && labels[params.get('backend')]) $('backend').value = params.get('backend');
  $('monitor-link').href = monitorUrl($('branch').value);renderBranchOptions();
  function el(tag, cls, text) { const item = document.createElement(tag); if (cls) item.className = cls; if (text !== undefined) item.textContent = String(text); return item; }
  function notice(id, message, error=false) { const node=$(id);node.textContent=message || '';node.classList.toggle('error',error); }
  function formatTime(value) { if (!value) return '—'; const date=new Date(value);return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN',{hour12:false}); }
  function statusLabel(status, session) { return session?.approval_cancel_pending && working(session) ? '本轮结束处理中' : startupFailed(session) ? '启动失败' : statuses[status] || status || '未知'; }
  function errorMessage(value) {
    if(value==null||value==='')return '';
    const message=typeof value==='string'?value:typeof value.message==='string'?value.message:'';
    if(value.codexErrorInfo==='serverOverloaded'||value.code==='serverOverloaded'||/selected model is at capacity|server overloaded/i.test(message))return '模型服务暂忙，可稍后在原任务重试；此提示不代表硬件或 Gate 验收失败。';
    const text=message.trim();return text?text.slice(0,800)+(text.length>800?'…':''):'本轮发生异常，请查看最近消息并在原任务继续处理。';
  }
  function reportedProvenance(session) {
    const report=session.reported_provenance;
    if(!report||report.source!=='agent_report'||typeof report.branch!=='string'||report.branch!==session.branch)return null;
    if(typeof report.candidate_commit!=='string'||!/^[0-9a-f]{40}$/i.test(report.candidate_commit))return null;
    const workspace=report.remote_task_workspace;
    if(typeof workspace!=='string'||workspace.length<2||workspace.length>2048||!workspace.startsWith('/')||workspace.startsWith('//')||/[\\\u0000-\u001f\u007f]/.test(workspace)||workspace.split('/').includes('..'))return null;
    const observed=report.observed_at;
    if(typeof observed!=='string'||observed.length>80||!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(observed)||!Number.isFinite(Date.parse(observed)))return null;
    const [year,month,day]=observed.slice(0,10).split('-').map(Number);
    if(day>new Date(Date.UTC(year,month,0)).getUTCDate())return null;
    const paths=Array.isArray(report.evidence_paths)?report.evidence_paths:[],evidence=[];
    for(const item of paths.slice(0,12)){
      const path=item?.path;
      if(typeof path!=='string'||!path||path.length>512||/^[\\/]|[:\u0000-\u001f\u007f]/.test(path)||path.split(/[\\/]/).some(part=>part==='..'||part===''))continue;
      const sha=typeof item.sha256==='string'&&/^[0-9a-f]{64}$/i.test(item.sha256)?item.sha256.toLowerCase():null;
      evidence.push(path+(sha?' · 上报 SHA256 '+sha:''));
    }
    if(paths.length>12)evidence.push('仅显示前 12 条上报条目中的有效相对路径。');
    return {candidate_commit:report.candidate_commit.toLowerCase(),remote_task_workspace:workspace,observed_at:observed,evidence_text:evidence.join('\n')||'未上报有效的相对证据路径'};
  }
  function renderProvenance(session) {
    const report=reportedProvenance(session);
    $('detail-candidate').textContent=report?.candidate_commit||'待核对 · 尚无有效的结构化提交记录';
    $('detail-remote-root').textContent=report?.remote_task_workspace||'待上报 · 尚无有效的结构化目录记录';
    $('detail-observed-at').textContent=report?.observed_at||'待上报';
    $('detail-provenance-source').textContent=report?'来源：agent 上报 · 尚未作为 Gate 验收证据':'待核对 · 尚无匹配此基线的有效上报';
    $('detail-provenance-evidence').textContent=report?.evidence_text||'待上报';
  }
  function sessionProgress(session) { return typeof session.progress_summary === 'string' && session.progress_summary.trim() ? session.progress_summary.trim() : session.last_agent_message || ''; }
  function latestSessionMessage(session) { const latest=typeof session.last_agent_message==='string'?session.last_agent_message.trim():'';return latest&&latest!==sessionProgress(session).trim()?latest:''; }
  function planMeta(session) { const source={artifact:'进度记录',notification:'实时计划'}[session.plan_source];return source?'计划来源：'+source+(session.plan_updated_at?' · 更新 '+formatTime(session.plan_updated_at):' · 更新时间未知'):''; }
  function progressWarningText(session) {
    if(!session.progress_warning)return '';
    const reasons={artifact_too_large:'记录超过 64 KiB 读取上限',artifact_unavailable:'记录暂时无法读取',artifact_changed:'读取时记录发生变化',artifact_invalid:'记录格式或任务标识无法校验',artifact_unsafe_path:'记录位置无法校验'};
    const prior=session.plan_source||session.progress_summary;
    return '最新进度未载入，'+(prior?'显示上次有效记录':'等待有效进度记录')+'。'+(reasons[session.progress_warning.code]||'记录无法校验')+'；记录恢复有效后会自动更新。';
  }
  function planStepText(status, monitor=false) {
    const labels=monitor?{pending:'待执行（历史记录）',in_progress:'未完成（历史记录）',completed:'已结束（历史记录）'}:{pending:'待执行',in_progress:'进行中',completed:'已完成'};
    return labels[status]||(monitor?'待确认（历史记录）':'待确认');
  }
  function current() { return [...state.sessions,...state.deletedSessions].find(item => String(item.id) === state.selected && (state.view==='trash'?!!item.deleted_at:!item.deleted_at)); }
  function working(session) { return ['starting','running','waiting_approval','waiting_input','interrupting'].includes(session?.status); }
  function startupFailed(session) { return !!session && session.status==='failed'&&!session.thread_id; }
  function desktopOwned(session) { return session?.execution_owner==='codex_desktop'; }
  function desktopEligible(session) { return !state.readOnly&&!!session&&(session.provider||'codex')==='codex'&&typeof session.thread_id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session.thread_id); }
  function renderDesktopEntry(session) {
    const localCodex=!state.readOnly&&(session.provider||'codex')==='codex',eligible=desktopEligible(session),button=$('desktop-session'),hint=$('desktop-note');
    button.hidden=!eligible;button.disabled=state.actionBusy;button.textContent='在 Codex 中继续';button.className='button '+(desktopOwned(session)||working(session)?'primary':'');button.title=working(session)&&!desktopOwned(session)?'暂停当前轮次后，在客户端打开同一个任务':'在客户端打开原会话';
    hint.hidden=!localCodex;
    hint.textContent=!localCodex?'':eligible?desktopOwned(session)?'任务已交给 Codex 客户端。点击可再次打开原会话；看板继续同步状态。':working(session)?'将暂停当前轮次并在客户端继续；远端 tmux 不会停止。':'在本机 Codex 客户端打开原会话，继续使用同一任务与工作目录。':startupFailed(session)?'启动尚未成功。重试启动原任务后，即可在 Codex 客户端继续。':session.thread_id?'会话 ID 无法核对，暂时不能在客户端打开。':'任务成功启动并建立会话后，即可在 Codex 客户端继续。';
  }
  function activeTask(session) { return !!session && !session.historical && ['prepared','starting','running','waiting_approval','waiting_input','interrupting'].includes(session?.status); }
  function visibleSessions(sessions=state.view==='trash'?state.deletedSessions:state.sessions) {
    const query=state.search.trim().toLocaleLowerCase();
    return prioritizedSessions(sessions.filter(session=>{
      if(state.view==='trash'?!session.deleted_at:session.deleted_at||(!state.showHistory&&!activeTask(session)))return false;
      if(state.agentFilter&&(session.provider||'codex')!==state.agentFilter)return false;
      const status=state.statusFilter;
      if(status==='running'?!['starting','running','interrupting'].includes(session.status):status==='waiting'?!['waiting_input','waiting_approval'].includes(session.status):status&&session.status!==status)return false;
      return !query||[session.name,session.id,session.backend,labels[session.backend],session.branch,session.ssh_alias,providerName(session.provider)].filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
    }));
  }
  function selectVisibleTask() {
    state.selectionRevision++;
    state.selected=selectSessionId(visibleSessions(),state.selected,{});
    state.pendingKey='';state.eventsKey='';
    renderList();renderDetail();
  }
  function setTaskView(view) {
    state.view=view;state.showHistory=view==='all';
    selectVisibleTask();
  }
  function managedTask(session) { return !!session&&/^[0-9a-f]{32}$/.test(session.id); }
  function canDeleteTask(session) { return !state.readOnly&&managedTask(session)&&!session.deleted_at&&!working(session)&&!session.approval_cancel_pending&&(!desktopOwned(session)||session.desktop_lease_released===true); }

  function taskPolicy(backend, branch, session) {
    const policy=session?.task_policy || state.policies[backend];
    return policy?.branch===branch && policy.mode==='monitor' ? policy : {mode:'adapt'};
  }
  function prioritizedSessions(sessions) {
    const adapt=[],monitor=[];
    for(const session of sessions)(taskPolicy(session.backend,session.branch,session).mode==='monitor'?monitor:adapt).push(session);
    return adapt.concat(monitor);
  }
  function selectSessionId(sessions, selected, target) {
    sessions=sessions.filter(session=>state.view==='trash'?!!session.deleted_at:!session.deleted_at);
    if(sessions.some(session=>String(session.id)===selected))return selected;
    if(target.session)return sessions.some(session=>String(session.id)===target.session)?target.session:null;
    const match=visibleSessions(sessions).find(session=>(!target.branch||session.branch===target.branch)&&(!target.backend||session.backend===target.backend));
    return match?String(match.id):null;
  }
  function missingSelectionMessage(target) {
    if(target.session)return '指定任务暂无记录，请核对任务链接或从列表选择。';
    const suffix=state.showHistory?'暂无任务，请展开「新建任务」后创建。':'暂无活跃任务，可在「全部」中查看历史任务。';
    if(target.backend)return '此分支的 '+(labels[target.backend]||target.backend)+' '+suffix;
    if(target.branch)return '此分支'+suffix;
    return '';
  }
  function approvalDecisions(params, monitor=false) {
    const available=Array.isArray(params.availableDecisions)?params.availableDecisions:['accept','decline','cancel'];
    return [...new Set(available.filter(value=>typeof value==='string'&&['accept','decline','cancel'].includes(value)&&(!monitor||value!=='accept')))];
  }
  function decisionLabel(decision) { return {accept:'允许本次操作',decline:'拒绝本次操作',cancel:'拒绝并结束本轮'}[decision]; }
  function policyLink(policy) {
    const pr=policy.pr,url=policy.pr_url||(typeof pr==='string'?pr:pr?.url||pr?.html_url);
    if(!url)return null;
    try{const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.hostname!=='github.com'||parsed.username||parsed.password||!/^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(parsed.pathname))return null;const number=Number.isInteger(pr)?pr:pr?.number,anchor=el('a','',number?'查看 PR #'+number+' ↗':'查看已有 PR ↗');anchor.href=parsed.href;anchor.target='_blank';anchor.rel='noopener noreferrer';return anchor;}catch(_){return null;}
  }
  function renderPolicy(node, policy) {
    node.replaceChildren();node.hidden=policy.mode!=='monitor';if(node.hidden)return;
    node.append(el('strong','','已有 PR · 仅监控'));
    const anchor=policyLink(policy);if(anchor)node.append(document.createTextNode(' · '),anchor);
    else if(Number.isInteger(policy.pr)||policy.pr?.number)node.append(document.createTextNode(' · PR #'+(policy.pr.number||policy.pr)));
    node.append(el('div','',policy.reason||'此 backend 由现有 PR 跟进，当前仅查看状态。'));
  }
  async function request(url, options={}) {
    const response = await fetch(projectUrl(url), {credentials:'same-origin',cache:'no-store',...options,headers:{'Content-Type':'application/json',...options.headers}});
    let result;
    try { result=await response.json(); } catch (_) { throw new Error('服务返回了无法读取的响应（HTTP '+response.status+'）。'); }
    if (!response.ok || result.error && !result.id && !Object.prototype.hasOwnProperty.call(result,'available')) {const error=new Error(errorMessage(result.error) || '请求失败（HTTP '+response.status+'）');error.result=result;error.status=response.status;throw error;}
    return result;
  }
  function post(url,body={}) { return request(url,{method:'POST',body:JSON.stringify(body)}); }
  function renderBranchOptions() {
    const value=$('branch').value.trim(),custom=$('branch-choice').value==='__custom__';
    const names=[...new Set([custom?'':value,...(state.branchNames||[])].filter(Boolean))];
    const placeholder=el('option','','请选择基线分支');placeholder.value='';
    const options=names.map(name=>{const option=el('option','',name);option.value=name;return option;});
    const manual=el('option','','输入其他分支…');manual.value='__custom__';
    $('branch-choice').replaceChildren(placeholder,...options,manual);
    $('branch-choice').value=custom?'__custom__':value;
    $('custom-branch-field').hidden=!custom;$('branch').type=custom?'text':'hidden';
  }
  function branchChoiceChanged() {
    const custom=$('branch-choice').value==='__custom__';
    $('custom-branch-field').hidden=!custom;$('branch').type=custom?'text':'hidden';
    if(!custom)$('branch').value=$('branch-choice').value;
    state.branchEdited=true;$('monitor-link').href=monitorUrl($('branch').value);invalidateCheck();
    if(custom)$('branch').focus();
  }
  async function loadBranchOptions() {
    if(state.readOnly||state.loadingBranches)return;
    state.loadingBranches=true;checkButtons();$('branch-hint').textContent='正在读取已有分支，可继续选择或填写基线分支…';
    try {
      const data=await request('/api/branches');
      const candidates=Array.isArray(data.branches)?data.branches.filter(branch=>typeof branch==='string'&&branch):[];
      state.branchNames=candidates;
      if(!$('branch').value.trim()&&!state.branchEdited&&typeof data.branch==='string')$('branch').value=data.branch;
      renderBranchOptions();
      $('branch-hint').textContent=candidates.length?'请选择已同步的远端分支，或选择“输入其他分支…”；创建时固定该分支的提交。':'暂未读到已有分支，可选择“输入其他分支…”手动填写。';
    } catch(error) {
      $('branch-hint').textContent='分支列表读取失败，可重试或选择“输入其他分支…”；当前选择和填写内容已保留。';
    } finally {state.loadingBranches=false;checkButtons();}
  }
  function fields(requireReady=true) {
    if (!$('custom-settings').checked) {
      const profile = selectedTaskProfile();
      if (!profile) throw new Error('请选择验证设备。');
      if (!isCompute(profile)) throw new Error('请选择计算设备；开发机和跳板机不用于适配任务。');
      if (!taskDeviceSupported(profile)) throw new Error('这台设备仅支持资源监控，暂不支持创建适配任务。');
      const body = {provider:$('agent-provider').value,profile_id:String(profile.id),automatic:true,branch:$('branch').value.trim()};
      if (!body.branch) throw new Error('请选择或输入基线分支。');
      const goal = $('goal').value.trim();if(goal)body.goal=goal;return body;
    }
    const ssh=$('ssh-alias').value.trim(), workspace=$('remote-workspace').value.trim(), direct=$('connection-mode').value==='direct';
    let connection;
    if(direct){const port=Number($('ssh-port').value);if(!$('ssh-host').value.trim()||!$('ssh-user').value.trim())throw new Error('请填写新连接的主机地址和登录用户。');if(!Number.isInteger(port)||port<1||port>65535)throw new Error('SSH 端口应为 1 到 65535 的整数。');connection={host:$('ssh-host').value.trim(),user:$('ssh-user').value.trim(),port,identity_file:$('identity-file').value.trim(),jump_alias:$('jump-alias').value.trim()};}
    else if (!ssh) throw new Error('请填写 SSH 别名。');
    if(requireReady){if(!labels[$('backend').value])throw new Error('请选择这台机器对应的 backend。');if(!workspace.startsWith('/'))throw new Error('请填写远端工作目录的绝对路径，例如 /workspace/vllm-plugin-FL。');const selected=selectedTaskProfile();if(selected&&!taskDeviceSupported(selected))throw new Error('请选择支持适配任务的计算节点；此设备仅用于资源监控或连接。');}
    let paths={};
    if ($('model-paths').value.trim()) { try { paths=JSON.parse($('model-paths').value); } catch (_) { throw new Error('模型路径需要有效的 JSON，例如 {"Qwen3.6-27B":"/models/Qwen3.6-27B"}。'); } }
    if (!paths || Array.isArray(paths) || typeof paths!=='object' || Object.values(paths).some(value=>typeof value!=='string')) throw new Error('模型路径应为「模型名称: 路径字符串」的 JSON 对象。');
    return {provider:$('agent-provider').value,profile_id:$('profile').value||undefined,backend:$('backend').value,branch:$('branch').value.trim(),ssh_alias:ssh||undefined,ssh_connection:connection,remote_workspace:workspace,model_paths:paths,goal:$('goal').value.trim()};
  }
  function connectionMode(){const direct=$('connection-mode').value==='direct',manual=$('custom-settings').checked;$('alias-connection').hidden=direct;$('direct-connection').hidden=!direct;$('ssh-alias').required=manual&&!direct;$('ssh-host').required=manual&&direct;$('ssh-user').required=manual&&direct;$('ssh-port').required=manual&&direct;}
  function configureTaskMode(){const manual=$('custom-settings').checked;$('profile').required=!manual;$('branch').required=true;for(const id of ['backend','remote-workspace'])$(id).required=manual;state.profileKey='';connectionMode();invalidateCheck();showProfiles();}
  function checkKey(){const body=fields();delete body.goal;return JSON.stringify(body);}
  function invalidateCheck(){state.checkedKey='';$('connection-check').hidden=true;$('monitor-after-start').hidden=true;checkButtons();}
  function checkButtons(){
    const busy=state.readOnly||state.creating||state.checking,manual=$('custom-settings').checked,profile=selectedTaskProfile();
    const policy=taskPolicy(manual?$('backend').value:profile?.backend||'',$('branch').value.trim()),monitor=policy.mode==='monitor',deviceReady=manual?(!profile||taskDeviceSupported(profile)):!!profile&&taskDeviceSupported(profile);
    renderPolicy($('create-policy'),policy);
    $('create-start').disabled=busy||!providerAvailable()||monitor||!deviceReady;
    $('create-only').disabled=busy||monitor||!deviceReady||(!manual&&!providerAvailable())||(['claude','flagscale'].includes($('agent-provider').value)&&!providerAvailable());
    $('create-start').textContent=state.creating?'正在准备设备与工作目录…':manual?(state.checkedKey?'创建并启动适配 agent':'检查连接并启动适配 agent'):'创建并启动任务';
    $('create-only').textContent='仅创建，稍后启动';$('check-machine').disabled=busy||!manual;$('save-profile').disabled=busy||!manual;
    $('create-form').querySelectorAll('input, select, textarea').forEach(input=>{input.disabled=busy;});$('custom-fields').disabled=busy||!manual;$('custom-fields').hidden=!manual;$('automatic-hint').hidden=manual;$('reload-branches').disabled=busy||state.loadingBranches;
    const provider=$('agent-provider').value,info=state.providers?.[provider],api=['claude','flagscale'].includes(provider);
    const reason=state.readOnly?'局域网仅查看任务。':state.creating?'正在准备，请等待当前操作完成。':state.checking?'正在检查连接，请稍候。':monitor?'已有适配 PR，请在分支进展中查看。':!deviceReady?profile&&!taskDeviceSupported(profile)?'这台设备仅支持资源监控，请选择其他设备。':'请先选择一台已采集的计算设备。':!providerAvailable()?api&&!info?.configured?'请先保存所选 Agent 的 API 配置。':'Agent 暂不可用，请检查本机连接。':'设备与 Agent 已就绪，创建后将在此页显示进展。';
    $('create-readiness').textContent=reason;$('create-start').title=reason;
    $('configure-agent').hidden=state.readOnly||!api;$('configure-agent').disabled=busy;
    $('configure-agent').textContent=info?.configured?'编辑 API 配置':'配置 API';
    $('agent-config-state').textContent=api?(info?.configured?'本机 API 配置已保存':'首次使用需配置 API'):'使用本机 Codex 登录';
    $('new-task').hidden=state.readOnly;$('new-task-link').hidden=state.readOnly;
    renderSshSync();
  }
  async function saveConnection(){
    const body=fields(false),prior=state.profiles.find(x=>String(x.id)===$('profile').value),metadata={};
    for(const field of ['hardware','source','backend_source','role','notes'])if(prior&&Object.prototype.hasOwnProperty.call(prior,field))metadata[field]=prior[field];
    if(labels[body.backend]||!prior||prior.backend!==body.backend)metadata.backend_source='manual';
    const result=await post('/api/codex-machines',{...metadata,id:body.profile_id,label:$('profile-label').value.trim()||prior?.label||body.ssh_alias||body.ssh_connection?.host,backend:body.backend,ssh_alias:body.ssh_alias,ssh_connection:body.ssh_connection,remote_workspace:body.remote_workspace,model_paths:body.model_paths});
    const saved=result.profile||result;if(!saved.id||!saved.ssh_alias)throw new Error('连接已保存，但服务未返回可使用的机器配置。');
    const index=state.profiles.findIndex(profile=>String(profile.id)===String(saved.id));if(index<0)state.profiles.push(saved);else state.profiles[index]=saved;showProfiles();$('profile').value=String(saved.id);$('ssh-alias').value=saved.ssh_alias;$('profile-label').value=saved.label||'';showProfileGuidance();return saved;
  }
  function renderCheck(result){
    const names={ssh:'SSH 连接',workspace:'远端项目目录',repository:'Git 仓库',gate_cases:'Gate 场景',tmux:'tmux 执行环境'},statuses={passed:'通过',failed:'失败',blocked:'受阻',warning:'需跟进'},fragment=document.createDocumentFragment();
    for(const check of result.checks||[]){const row=el('div','check-item'),copy=el('div','',names[check.name]||(check.name?.startsWith('model:')?'模型路径 · '+check.name.slice(6):check.name));copy.append(el('small','',check.detail||''));row.append(el('span','pill '+(statuses[check.status]?check.status:'warning'),statuses[check.status]||'待确认'),copy);fragment.append(row);}
    if(!fragment.childNodes.length)fragment.append(el('p','',errorMessage(result.error)||'未收到连接检查明细。'));
    const remote=result.remote||{};$('check-items').replaceChildren(fragment);$('check-title').textContent=result.ok?(result.checks?.some(check=>check.status==='warning')?'连接通过，有待跟进项':'验证环境已就绪'):'验证环境需要处理';$('check-note').textContent=result.ok?['分支：'+(remote.git_branch||'待核对'),remote.git_commit?'提交：'+remote.git_commit.slice(0,12):'','检查时间：'+formatTime(result.checked_at)].filter(Boolean).join(' · '):errorMessage(result.error)||'请根据上方失败项调整连接或目录，再次检查。';const argv=result.terminal_command_argv;$('check-terminal').hidden=result.ok||!Array.isArray(argv)||!argv.length;$('check-terminal-command').textContent=Array.isArray(argv)&&argv.length?'& '+argv.map(arg=>"'"+String(arg).replace(/'/g,"''")+"'").join(' '):'';$('connection-check').hidden=false;
  }
  async function checkMachine(){
    if(state.readOnly||state.checking||!$('custom-settings').checked)return false;if(!$('create-form').reportValidity())return false;
    try{const body=fields();if(!body.branch)throw new Error('请填写目标分支。');}catch(error){notice('form-notice',error.message,true);return false;}
    state.checking=true;state.checkedKey='';$('connection-check').hidden=true;checkButtons();notice('form-notice','正在保存连接并检查 SSH、项目目录、Gate 场景和 tmux…');
    try{const saved=await saveConnection(),body=fields(),submittedKey=checkKey();const result=await post('/api/codex-machines/check',{profile_id:saved.id,backend:body.backend,branch:body.branch,remote_workspace:body.remote_workspace,model_paths:body.model_paths});if(checkKey()!==submittedKey){invalidateCheck();notice('form-notice','检查期间连接或验收目标已修改，请重新检查。',true);return false;}renderCheck(result);if(!result.ok){notice('form-notice','连接检查未通过，请先处理上方结果。',true);return false;}state.checkedKey=submittedKey;$('create-start').textContent='创建并启动适配 agent';notice('form-notice','连接检查通过，可以启动自动适配任务。');return true;}
    catch(error){if(error.result?.checks)renderCheck(error.result);notice('form-notice',error.message,true);return false;}finally{state.checking=false;checkButtons();}
  }
  function sshConfigText(profile) {
    if (state.readOnly) return '';
    const value = profile?.ssh_config_connection;
    if (!value || typeof value !== 'object') return '';
    return [value.host ? '主机 '+value.host : '',value.user ? '用户 '+value.user : '',value.port ? '端口 '+value.port : ''].filter(Boolean).join(' · ');
  }
  function renderSshSync(info) {
    if (info && typeof info === 'object') state.sshSync = info;
    $('sync-ssh').hidden = state.readOnly === true || state.machineSource==='jumpserver'&&!state.jumpserverSettings;
    if(state.machineSource==='jumpserver'){
      $('sync-ssh').disabled=state.readOnly||!state.jumpserverSettings||state.sshSyncBusy||state.creating||state.checking;
      $('sync-ssh').textContent=state.sshSyncBusy?'正在同步机器…':'刷新机器列表';
      if(!state.jumpserverSettings){notice('ssh-sync-status','机器来自 JumpServer，请由维护者在本机设备页同步授权机器。');return;}
      const data=state.jumpserverSync;
      if(state.sshSyncBusy){notice('ssh-sync-status','正在从 JumpServer 读取授权机器，完成后自动更新设备列表…');return;}
      const failure=state.sshSyncManual?.status==='error'?state.sshSyncManual.error:data?.error;
      if(failure){notice('ssh-sync-status',errorMessage(failure)+'；保留上次机器列表。',true);return;}
      notice('ssh-sync-status',data?.updated_at?'JumpServer 已同步 '+Math.max(0,Number(data.asset_count)||0)+' 台授权机器 · '+formatTime(data.updated_at):'设备来自 JumpServer；在设备资源页登录后即可刷新授权机器。');return;
    }
    $('sync-ssh').disabled = state.readOnly || state.sshSyncBusy || state.creating || state.checking;
    $('sync-ssh').textContent = state.sshSyncBusy ? '正在同步…' : '同步 SSH 配置';
    if (state.sshSyncBusy) {notice('ssh-sync-status','正在读取本机 SSH 配置并更新设备列表…');return;}
    const value = state.sshSyncManual || state.sshSync;
    if (!value) return;
    const count = item => Array.isArray(item) ? item.length : Math.max(0, Number(item) || 0);
    const error = value.error ? errorMessage(value.error) : ['error','failed','missing'].includes(value.status) ? '同步失败，请重试' : '';
    if (error) {notice('ssh-sync-status',error,true);return;}
    const compute=state.profiles.filter(profile=>(profile.role||'compute')==='compute'),recognized=compute.filter(profile=>labels[profile.backend]).length;
    notice('ssh-sync-status',[
      value.checked_at ? (state.sshSyncManual?'手动同步完成于 ':'同步于 ') + formatTime(value.checked_at) : '同步时间待确认',
      '读取 '+count(value.aliases)+' 个 SSH 别名 · 已识别 '+recognized+' 台 · 无法识别 '+(compute.length-recognized)+' 台',
      value.changed ? '新增 '+count(value.added)+' · 更新 '+count(value.updated)+' · 移除 '+count(value.removed)+(value.classified?' · 重新分类 '+count(value.classified):'') : 'SSH 配置无变化',
    ].join(' · '));
  }
  async function syncSshConfig() {
    if(state.machineSource==='jumpserver'){await refreshJumpserverMachines();return;}
    if (state.readOnly || state.sshSyncBusy || state.creating || state.checking) return;
    state.profileRevision=(state.profileRevision||0)+1;
    state.sshSyncBusy = true;renderSshSync();
    try {
      const result = await post('/api/codex-machines/sync-ssh');
      if (result.ssh_config_sync?.status!=='synced' || !Array.isArray(result.profiles)) throw new Error(errorMessage(result.ssh_config_sync?.error)||'未收到有效的 SSH 同步结果，请重试。');
      state.profiles = result.profiles;if(Object.prototype.hasOwnProperty.call(result,'task_devices'))state.taskDevices=Array.isArray(result.task_devices)?result.task_devices:[];showProfiles();
      state.sshSyncManual=result.ssh_config_sync;renderSshSync(result.ssh_config_sync);
      if (result.ssh_config_sync.changed) invalidateCheck();
    } catch (error) {state.sshSyncManual={status:'error',error:error.message};}
    finally {state.profileRevision++;state.sshSyncBusy = false;renderSshSync();checkButtons();}
  }
  // JumpServer credentials and asset synchronization are available only on the host.
  function applyMachineCapabilities(capabilities){
    const source=capabilities.machine_source==='jumpserver'?'jumpserver':'ssh_config';
    if(state.machineSource!==source){state.machineSourceRevision++;state.profileRevision++;state.sshSyncManual=null;state.jumpserverSync=null;state.sshSyncBusy=false;}
    state.machineSource=source;state.jumpserverSettings=capabilities.jumpserver_settings===true;renderSshSync();
  }
  function acceptMachineSync(data){
    if(!data||typeof data.enabled!=='boolean')throw new Error('未收到有效的机器列表同步状态，请重试。');
    const previous=state.jumpserverSync;state.jumpserverSync=data;
    if(!data.enabled){state.machineSource='ssh_config';state.machineSourceRevision++;state.sshSyncManual=null;state.sshSyncBusy=false;state.profileRevision++;renderSshSync();return;}
    state.sshSyncBusy=data.refreshing===true;
    if(!data.refreshing&&!data.error&&data.updated_at&&data.updated_at!==previous?.updated_at){state.profileRevision++;state.sshSyncManual=null;invalidateCheck();}
    renderSshSync();checkButtons();
  }
  async function refreshJumpserverMachines(){
    if(state.readOnly||!state.jumpserverSettings||state.sshSyncBusy||state.creating||state.checking)return;
    const revision=++state.machineSourceRevision;state.profileRevision++;state.sshSyncBusy=true;state.sshSyncManual=null;renderSshSync();
    try{const data=await post('/api/jumpserver/refresh');if(revision!==state.machineSourceRevision)return;acceptMachineSync(data);}
    catch(error){if(revision===state.machineSourceRevision){if(error.result&&typeof error.result.enabled==='boolean')state.jumpserverSync=error.result;state.sshSyncManual={status:'error',error:error.message};state.sshSyncBusy=false;if(error.status===401||error.status===403){state.readOnly=true;state.jumpserverSettings=false;}}}
    finally{if(revision===state.machineSourceRevision){state.profileRevision++;renderSshSync();checkButtons();}}
  }
  async function pollJumpserverMachines(){
    if(document.hidden||state.readOnly||state.machineSource!=='jumpserver'||!state.jumpserverSettings||state.jumpserverPoll||!state.jumpserverSync?.refreshing)return;
    const revision=state.machineSourceRevision;state.jumpserverPoll=true;
    try{const data=await request('/api/jumpserver');if(revision===state.machineSourceRevision)acceptMachineSync(data);}
    catch(error){if(revision===state.machineSourceRevision){if(error.result&&typeof error.result.enabled==='boolean')state.jumpserverSync=error.result;state.sshSyncManual={status:'error',error:error.message};state.sshSyncBusy=false;if(error.status===401||error.status===403){state.readOnly=true;state.jumpserverSettings=false;}renderSshSync();}}
    finally{state.jumpserverPoll=false;}
  }
  async function syncMachineSource(){
    if(state.readOnly||state.sshSyncBusy||state.creating||state.checking)return;
    if(state.machineSource==='jumpserver'&&!state.jumpserverSettings)return;
    const revision=++state.machineSourceRevision;state.sshSyncBusy=true;renderSshSync();
    try{const capabilities=await request('/api/capabilities');if(revision!==state.machineSourceRevision)return;state.sshSyncBusy=false;state.readOnly=capabilities.read_only===true;applyMachineCapabilities(capabilities);if(!state.readOnly)await syncSshConfig();}
    catch(error){state.sshSyncManual={status:'error',error:error.message};state.sshSyncBusy=false;renderSshSync();}
  }
  async function taskTick(){if(document.hidden)return;await pollJumpserverMachines();if(!document.hidden)await refresh(true);}

  function showProfiles() {
    const profiles=pickerProfiles(),manual=$('custom-settings').checked,key=JSON.stringify([manual,profiles]);
    showProfileGuidance();
    if(key===state.profileKey){state.profileRenderPending=false;return;}
    // A polling update must not close or replace a device menu being used.
    if(document.activeElement===$('profile')){state.profileRenderPending=true;return;}
    state.profileRenderPending=false;state.profileKey=key;
    const selected=$('profile').value;
    if(state.checkedKey&&profiles.find(profile=>String(profile.id)===selected)?.ssh_config_changed)invalidateCheck();
    $('profile').replaceChildren(el('option','',manual?'新增验证机器':profiles.length?'请选择设备':'暂无已采集设备'));
    $('profile').firstChild.value='';
    const groups=new Map();
    for(const profile of profiles){const group=!isCompute(profile)?profile.role:profile.backend==='rocm'||labels[profile.backend]?profile.backend:'unknown';if(!groups.has(group))groups.set(group,[]);groups.get(group).push(profile);}
    const inventory=document.createDocumentFragment();$('machine-count').textContent=String(profiles.length);
    const backends=[...orderedBackends,'rocm'].sort((a,b)=>a==='cuda'?-1:b==='cuda'?1:profileBackendLabel({backend:a}).localeCompare(profileBackendLabel({backend:b}),'en'));
    for(const group of [...backends,'unknown','development','gateway']){
      const members=groups.get(group);if(!members?.length)continue;
      const title=group==='development'?'开发机 / 看板部署节点':group==='gateway'?'跳板机（连接入口）':group==='unknown'?'无法识别':profileBackendLabel({backend:group});
      const options=el('optgroup');options.label=title;const section=el('section','machine-group');section.append(el('h3','',title));
      for(const profile of members){
        const hardware=metadataText(profile.hardware),name=profile.label||profile.ssh_alias||profile.id,health=machineHealth(profile),connection=sshConfigText(profile),supported=taskDeviceSupported(profile);
        const option=el('option','',[name,profile.ssh_alias===name?'':profile.ssh_alias,hardware,connection,!supported?'仅资源监控':profile.ssh_config_changed?'SSH 配置已更新，请重新检查':health.ssh.label].filter(Boolean).join(' · '));
        option.value=String(profile.id);option.disabled=!supported;options.append(option);
        const entry=el('div','machine-entry');entry.append(el('strong','',name),el('span','mono',profile.ssh_alias||'—'),el('p','','硬件：'+(hardware||'待确认')));
        const status=profile.role==='development'?'开发机 · 看板部署节点':profile.role==='gateway'?'跳板机 · 不用于执行升级':!supported?'仅资源监控 · 暂不支持适配任务':!labels[profile.backend]?'无法识别设备类型':manual&&!profile.remote_workspace?'待补充远端目录':'Backend：'+profileBackendLabel(profile);
        if(connection)entry.append(el('p','','SSH 配置：'+connection));if(profile.ssh_config_changed)entry.append(el('p','hint','SSH 配置已更新，请重新检查'));
        entry.append(el('span','pill',status));appendMachineHealth(entry,health);section.append(entry);
      }
      $('profile').append(options);inventory.append(section);
    }
    if(!profiles.length)inventory.append(el('p','hint',manual?'暂无已保存的机器。':'暂无已采集设备，请先到设备资源页刷新采集。'));
    $('machine-inventory').replaceChildren(inventory);$('profile').value=profiles.some(profile=>String(profile.id)===selected)?selected:'';showProfileGuidance();
  }
  function pickerProfiles(){return !$('custom-settings').checked&&Array.isArray(state.taskDevices)?state.taskDevices:state.profiles;}
  function selectedTaskProfile(){return pickerProfiles().find(profile=>String(profile.id)===$('profile').value);}
  function isCompute(profile){return (profile?.role||'compute')==='compute';}
  function taskDeviceSupported(profile){return !!profile&&isCompute(profile)&&profile.backend!=='rocm'&&profile.task_supported!==false;}
  function profileBackendLabel(profile){return profile?.backend==='rocm'?'AMD / 超威半导体':labels[profile?.backend]||profile?.backend_label||'无法识别';}
  function renderDeviceObservation(profile){
    const manual=$('custom-settings').checked,observation=profile?.device_observation;
    if(!manual){const value=labels[profile?.backend]?profile.backend:'';if($('backend').value!==value){$('backend').value=value;if(state.checkedKey)invalidateCheck();}}
    $('profile-backend').textContent=profile?profileBackendLabel(profile)+(taskDeviceSupported(profile)?'':' · 仅资源监控'):'请先选择设备';
    const details=[];
    if(observation?.updated_at)details.push('采集时间：'+formatTime(observation.updated_at));
    else if(profile)details.push('暂无硬件采集时间');
    if(observation?.stale)details.push('采集结果已过期，创建时将重新确认');
    else if(observation&&observation.verified!==true)details.push('硬件尚未核验，创建时将重新识别');
    else if(observation?.verified===true)details.push('已核验实际硬件');
    else if(profile)details.push('创建时将识别实际硬件');
    if(manual&&profile)details.push('自定义模式：以下方手动选择的 Backend 为准');
    if(!profile)details.push(manual?'可选已有档案，或在高级设置中填写新连接。':'仅列出设备资源页已采集的机器；未找到的设备请先刷新采集。');
    $('profile-observation').textContent=details.join(' · ');$('profile-resources-link').href=projectUrl('/devices');
  }
  function machineHealth(profile){
    const full=profile.last_check,connection=profile.last_connection_check,time=record=>{const value=Date.parse(record?.checked_at);return Number.isNaN(value)?-Infinity:value;};
    const candidates=[connection,full].filter(record=>record&&Array.isArray(record.checks)&&record.checks.some(check=>check.name==='ssh'));
    const latest=candidates.reduce((best,record)=>!best||time(record)>time(best)?record:best,null),check=latest?.checks.find(item=>item.name==='ssh');
    const ssh={status:'unknown',label:'SSH 未检查',at:latest?.checked_at,detail:check?.detail||errorMessage(latest?.error)||''};
    if(check?.status==='passed'){ssh.status=time(latest)===-Infinity?'unknown':'passed';ssh.label=ssh.status==='passed'?'SSH 可连接':'SSH 曾连接 · 时间未知';}
    else if(check?.status==='failed'||check?.status==='blocked'){ssh.status='failed';ssh.label='SSH 连接失败';}
    const environment={status:'unknown',label:'环境未预检',at:full?.checked_at,detail:errorMessage(full?.error)||''};
    if(!isCompute(profile)){environment.label='不用于 backend 验收';environment.at=null;}
    else if(!labels[profile.backend]||!profile.remote_workspace){environment.label='环境待配置';environment.detail=[!labels[profile.backend]?'无法识别设备类型':'',!profile.remote_workspace?'待填写远端项目目录':''].filter(Boolean).join('；');}
    else if(full){
      const superseded=ssh.status==='failed'&&latest!==full&&time(latest)>=time(full),changed=full.remote?.workspace&&full.remote.workspace!==profile.remote_workspace;
      if(superseded||changed){environment.status='stale';environment.label='环境需重检';environment.detail=superseded?'完整预检之后 SSH 检查失败，请重新确认验证环境。':'远端项目目录已改变，请重新进行完整预检。';}
      else if(full.ok===true){environment.status=time(full)===-Infinity?'stale':'passed';environment.label=environment.status==='passed'?'环境预检通过':'预检时间未知 · 需重检';environment.detail=(full.checks||[]).filter(item=>item.status==='warning').map(item=>item.detail).join('；');}
      else if(full.ok===false){environment.status='failed';environment.label='环境预检失败';environment.detail=errorMessage(full.error)||(full.checks||[]).filter(item=>item.status==='failed'||item.status==='blocked').map(item=>item.detail).join('；');}
    }
    if (profile.ssh_config_changed) {ssh.status='stale';ssh.label='SSH 配置已更新';ssh.at=null;ssh.detail='SSH 配置已更新，请重新检查';if(isCompute(profile)){environment.status='stale';environment.label='环境需重检';environment.at=null;environment.detail=ssh.detail;}}
    return {ssh,environment};
  }
  function appendMachineHealth(entry,health){
    const box=el('div','machine-checks');for(const result of [health.ssh,health.environment]){const row=el('p');row.append(el('span','pill '+result.status,result.label),el('time','',result.at?formatTime(result.at):'尚无检查时间'));box.append(row);}
    const details=[health.ssh.detail,health.environment.detail].filter(Boolean);if(details.length){const disclosure=el('details');disclosure.open=health.ssh.status==='failed'||health.environment.status==='failed';disclosure.append(el('summary','','检查详情'),el('p','check-detail',details.join('\n')));box.append(disclosure);}entry.append(box);
  }
  function metadataText(value){return typeof value==='string'?value:value==null?'':Array.isArray(value)?value.join(' · '):JSON.stringify(value);}
  function showProfileGuidance(){const profile=selectedTaskProfile();renderDeviceObservation(profile);if(!profile){$('profile-guidance').textContent='';return;}const lines=[],health=machineHealth(profile),connection=sshConfigText(profile),manual=$('custom-settings').checked;if(connection)lines.push('SSH 配置：'+connection);if(profile.ssh_config_changed)lines.push('SSH 配置已更新，请重新检查');for(const result of (manual?[health.ssh,health.environment]:[health.ssh])){lines.push(result.label+(result.at?' · '+formatTime(result.at):''));if(result.status==='failed'||result.status==='stale')if(result.detail)lines.push(result.detail);}if(profile.source)lines.push('来源：'+metadataText(profile.source));if(!labels[profile.backend]&&profile.backend!=='rocm'&&isCompute(profile))lines.push('无法识别：设备类型尚未确认，创建时将尝试读取实际硬件。');if(profile.backend_source)lines.push('设备分类依据：'+metadataText(profile.backend_source));if(profile.notes)lines.push(metadataText(profile.notes));if(!isCompute(profile))lines.push(profile.role==='development'?'开发机 / 看板部署节点，不用于 backend 升级任务。':'连接入口，不用于 backend 升级任务。');else if(!taskDeviceSupported(profile))lines.push('此设备仅支持资源监控，暂不支持创建适配任务。');else if(manual){if(!labels[profile.backend])lines.push('此机器的 backend 尚未确认，请手动选择。');if(!profile.remote_workspace)lines.push('尚未记录远端工作目录，请在下方补充。');}else lines.push('任务创建时将自动识别设备并准备工作目录与验收环境。');$('profile-guidance').textContent=lines.join('\n');}
  function renderList() {
    const sessions=visibleSessions(),trash=state.view==='trash',filtered=!!(state.search||state.agentFilter||state.statusFilter);
    for(const view of ['active','all','trash'])$('view-'+view).setAttribute('aria-pressed',String(state.view===view));
    $('count-active').textContent=String(state.sessions.filter(activeTask).length);$('count-all').textContent=String(state.sessions.length);$('count-trash').textContent=String(state.deletedSessions.length);
    $('session-count').textContent=String(sessions.length);$('session-count').title='当前筛选显示 '+sessions.length+' 个任务';$('no-sessions').hidden=sessions.length>0;
    const onlyHistory=!state.showHistory&&state.sessions.length>0;
    $('no-sessions-title').textContent=filtered?'没有匹配的任务':trash?'回收站为空':onlyHistory?'暂无活跃任务':'暂无任务';
    $('no-sessions-note').textContent=filtered?'试试其他关键词，或清空状态和 Agent 筛选。':trash?'删除的任务会保留在这里，可随时恢复。':onlyHistory?'切换「全部」可查看和继续历史任务，也可以创建新任务。':'选择设备和 Agent，创建第一个升级任务。';
    const key=JSON.stringify([state.selected,state.view,state.showHistory,state.search,state.statusFilter,state.agentFilter,sessions.map(session=>[session.id,session.name,session.backend,session.branch,session.ssh_alias,session.provider,session.status,session.approval_cancel_pending,session.deleted_at,session.updated_at,session.created_at,session.progress_summary,session.progress_warning,session.last_agent_message])]);if(key===state.listKey)return;state.listKey=key;
    const rows=sessions.map(session=>{
      const id=String(session.id), subtitle=[session.branch,session.ssh_alias,providerName(session.provider)].filter(Boolean).join(' · ');
      const summary=trash?'可从回收站恢复':progressWarningText(session)||latestSessionMessage(session)||sessionProgress(session)||'打开任务查看进展';
      return {id,selected:id===state.selected,title:session.name||labels[session.backend]||session.backend,statusClass:!trash&&statuses[session.status]?session.status:'',statusLabel:trash?'已删除':statusLabel(session.status,session),subtitle,summary:summary.slice(0,180),time:(trash?'删除于 ':'更新于 ')+formatTime(session.deleted_at||session.updated_at||session.created_at)};
    });
    setTaskList({rows,onSelect(id){state.selectionRevision++;state.selected=id;state.pendingKey='';state.eventsKey='';notice('session-notice','');notice('trash-notice','');renderList();renderDetail();}});
  }
  function eventOrigin(event) {
    const scope=['root','child'].includes(event.source_scope)?event.source_scope:'unknown';
    const threadId=typeof event.source_thread_id==='string'?event.source_thread_id.trim():'';
    return {scope,threadId,label:({root:'主任务',child:'子任务',unknown:'未知来源'})[scope]+(threadId?' · '+threadId.slice(0,12):' · thread 未记录')};
  }
  function summarizeEvent(event, monitor=false) {
    const method=event.method || event.type || 'event', p=event.params || {}, item=p.item || {};
    if(method==='item/completed'&&item.type==='commandExecution'){
      const exit=Number.isInteger(item.exitCode)?String(item.exitCode):'未知';
      const command=typeof item.command==='string'?item.command:item.command?JSON.stringify(item.command):'';
      return '本次单命令 OS 退出码：'+exit+'（不代表测试或 Gate 结论）'+(command?'\n'+command:'');
    }
    if(typeof p.delta==='string')return p.delta;
    if(typeof p.text==='string')return p.text;
    if(typeof p.message==='string')return p.message;
    if(p.message?.content)return Array.isArray(p.message.content)?p.message.content.map(x=>x.text||'').join('\n'):String(p.message.content);
    if(typeof item.text==='string')return item.text;
    if(Array.isArray(item.content))return item.content.map(x=>x.text||x.message||'').filter(Boolean).join('\n');
    if(item.command)return typeof item.command==='string'?item.command:JSON.stringify(item.command);
    if(p.error)return typeof p.error==='string'?p.error:JSON.stringify(p.error);
    if(p.turn?.error)return errorMessage(p.turn.error);
    if(method==='turn/completed'){
      const scope=eventOrigin(event).scope;
      if(scope==='child')return '子任务本轮已结束。主任务进展请以上方任务状态为准。';
      if(scope==='unknown')return '来源未确认的本轮已结束，请结合事件来源查看。';
      return monitor?'主任务本轮已结束。此任务仅监控已有 PR，可查看历史输出。':'主任务本轮已结束。可查看输出并发送下一步指令。';
    }
    if(method==='turn/started')return 'Agent 正在处理任务。';
    if(method==='thread/started')return '已建立 agent 会话。';
    return '';
  }
  function eventLabel(method, scope) { if(method.includes('agentMessage'))return 'Codex';if(method.includes('commandExecution'))return '命令执行';if(method.includes('fileChange'))return '文件变更';if(method.includes('reasoning'))return '处理进展';if(method==='turn/completed')return scope==='child'?'子任务本轮结束':scope==='root'?'主任务本轮结束':'来源未确认的本轮结束';if(method==='turn/started')return '开始执行';if(method==='item/started')return '开始处理';if(method==='item/completed')return '处理结果';return method; }
  function drawEventRows(session, events, box, emptyText) {
    const monitor=taskPolicy(session.backend,session.branch,session).mode==='monitor';
    const fragment=document.createDocumentFragment(),groups=[];
    for(const event of events){const method=event.method||event.type||'event',p=event.params||{},origin=eventOrigin(event),text=summarizeEvent(event,monitor);const prior=groups[groups.length-1];if(method.endsWith('/delta')&&prior?.method===method&&prior.itemId===(p.itemId||p.item_id||'')&&origin.threadId&&prior.origin.scope===origin.scope&&prior.origin.threadId===origin.threadId){prior.text+=text;prior.at=event.at;prior.count++;}else groups.push({method,text,at:event.at,itemId:p.itemId||p.item_id||'',origin,event,count:1});}
    if(!groups.length)fragment.append(el('div','event-empty',emptyText));
    for(const group of groups){const row=el('div','event');const header=el('div','event-header'),origin=el('span','event-source',group.origin.label);if(group.origin.threadId)origin.title=group.origin.threadId;header.append(el('strong','',eventLabel(group.method,group.origin.scope)),origin,el('time','',formatTime(group.at)));row.append(header);if(group.text)row.append(el('div','event-text',group.text));const details=el('details');details.append(el('summary','',group.count>1?'事件详情 · 已合并 '+group.count+' 段输出':'事件详情'),el('pre','',JSON.stringify(group.event,null,2)));row.append(details);fragment.append(row);}
    box.replaceChildren(fragment);
  }
  function renderEvents(session) {
    const monitor=taskPolicy(session.backend,session.branch,session).mode==='monitor';
    const events=Array.isArray(session.events)?session.events:[],key=JSON.stringify([session.id,session.status,monitor,events]);if(key===state.eventsKey)return;state.eventsKey=key;
    const box=$('events'),nearBottom=box.scrollHeight-box.scrollTop-box.clientHeight<55;
    drawEventRows(session,events,box,monitor?'尚无历史事件。此任务仅监控已有 PR。':session.status==='prepared'?'任务已准备。点击「启动任务」后显示 Codex 输出。':'等待 Codex 输出…');
    $('event-count').textContent=events.length?'最近 '+events.length+' 条事件':'';if(nearBottom)box.scrollTop=box.scrollHeight;
  }
  function historyFor(session) {
    if(state.eventHistory?.sessionId!==session.id)state.eventHistory={sessionId:session.id,cursor:null,page:null,hasMore:true,loading:false,error:'',renderKey:''};
    return state.eventHistory;
  }
  function renderEventHistory(session) {
    const history=historyFor(session),button=$('older-events'),page=history.page;
    button.disabled=history.loading||(!history.hasMore&&page?.status!=='unavailable');
    button.textContent=history.loading?'正在读取…':history.cursor?'加载更早事件':page&&!history.hasMore&&page.status!=='unavailable'?'已到历史开头':'读取历史事件';
    const warnings=Array.isArray(page?.warnings)?page.warnings:[];
    $('history-note').textContent=history.error||(!page?'实时列表仅保留最近的事件。可读取较早记录；历史事件不代表验收通过。':page.status==='unavailable'?'历史日志暂不可用，可稍后重试。':warnings.length?'部分记录损坏、不完整或超出读取上限；这里只显示可读取记录。历史事件不代表验收通过。':(history.hasMore?'可继续读取更早记录。':'已到可读取历史的开头。')+' 每次显示一页，实时列表持续更新。');
    const events=Array.isArray(page?.events)?page.events:[],key=JSON.stringify([session.id,taskPolicy(session.backend,session.branch,session).mode,events]);
    if(key!==history.renderKey){drawEventRows(session,events,$('history-events'),page?'本页没有可显示的完整事件。':'点击上方按钮读取历史事件。');history.renderKey=key;}
    $('history-count').textContent=page?('本页 '+events.length+' 条事件'):'';
  }
  async function loadOlderEvents() {
    const session=current();if(!session)return;
    const history=historyFor(session);if(history.loading||(!history.hasMore&&history.page?.status!=='unavailable'))return;
    history.loading=true;history.error='';renderEventHistory(session);
    try{
      const query=new URLSearchParams({limit:'80'});if(history.cursor)query.set('cursor',history.cursor);
      const page=await request(API+'/'+encodeURIComponent(session.id)+'/events?'+query);
      if(current()?.id!==session.id||state.eventHistory!==history)return;
      if(page.session_id!==session.id||!Array.isArray(page.events)||page.events.length>80||(page.has_more===true&&(!page.next_cursor||typeof page.next_cursor!=='string')))throw new Error('历史记录与当前任务不匹配，请重试。');
      history.page=page;history.hasMore=page.has_more===true;history.cursor=history.hasMore&&typeof page.next_cursor==='string'?page.next_cursor:null;
    }catch(error){if(current()?.id===session.id&&state.eventHistory===history){history.error=error.message;history.cursor=null;history.hasMore=true;}}
    finally{history.loading=false;if(current()?.id===session.id&&state.eventHistory===history)renderEventHistory(session);}
  }
  async function respond(session, requestId, response) { await act(session,'respond',{request_id:requestId,response}); }
  function responseButton(title, kind, handler) { const button=el('button','button small '+(kind||''),title);button.type='button';button.addEventListener('click',async()=>{button.disabled=true;try{await handler();}finally{if(button.isConnected)button.disabled=false;}});return button; }
  function renderPending(session) {
    const monitor=taskPolicy(session.backend,session.branch,session).mode==='monitor';
    const requests=Array.isArray(session.pending_requests)?session.pending_requests:[],readOnly=state.readOnly||desktopOwned(session),key=JSON.stringify([session.id,requests,monitor,readOnly]);if(key===state.pendingKey)return;state.pendingKey=key;
    const container=$('pending-requests');container.replaceChildren();
    for(const pending of requests){const method=pending.method||'',p=pending.params||{},box=el('section','request');box.append(el('h3','',method==='item/tool/requestUserInput'?'Codex 需要你的回答':'Codex 等待授权'));const details=el('details');details.open=true;details.append(el('summary','',method),el('pre','',JSON.stringify(p,null,2)));box.append(details);const actions=el('div','actions');
      if(readOnly){box.append(el('p','',desktopOwned(session)?'请在 Codex 客户端处理授权或提问；看板仅同步此任务的状态。':'此页面仅查看任务状态。'));container.append(box);continue;}
      if(monitor){
        box.append(el('p','','已有 PR · 仅监控，请拒绝待执行操作或中断当前执行。'));
        if(method==='item/permissions/requestApproval')actions.append(responseButton('拒绝权限','',()=>respond(session,pending.id,{permissions:{},scope:'turn'})));
        else if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method))for(const decision of approvalDecisions(p,true))actions.append(responseButton(decisionLabel(decision),'',()=>respond(session,pending.id,{decision})));
      }else if(method==='item/tool/requestUserInput'){
        const questionInputs=[];
        for(const question of p.questions||[]){const wrap=el('div','question'),fieldset=el('fieldset');fieldset.append(el('legend','',question.question||question.header||question.id));const entries=[];
          for(const [idx,option] of (question.options||[]).entries()){const label=el('label','option'),input=el('input');input.type=question.isMultiSelect||question.is_multiple_choice?'checkbox':'radio';input.name='answer-'+session.id+'-'+pending.id+'-'+question.id;input.value=typeof option==='string'?option:option.label||String(idx);const copy=el('span','',typeof option==='string'?option:option.label);if(option.description)copy.append(el('small','',option.description));label.append(input,copy);fieldset.append(label);entries.push(input);}
          const text=el('input','answer-text');text.type=question.isSecret?'password':'text';text.placeholder=entries.length?'也可以补充文字回答':'填写回答';text.setAttribute('aria-label',question.question||question.id||'回答');fieldset.append(text);wrap.append(fieldset);box.append(wrap);questionInputs.push({id:question.id,entries,text});
        }
        actions.append(responseButton('提交回答','primary',async()=>{const answers={};for(const question of questionInputs){const values=question.entries.filter(x=>x.checked).map(x=>x.value);if(question.text.value.trim())values.push(question.text.value.trim());if(!values.length){notice('session-notice','请回答所有问题后提交。',true);return;}answers[question.id]={answers:values};}await respond(session,pending.id,{answers});}));
      }else if(method==='item/permissions/requestApproval'){
        box.append(el('p','','请核对上方请求的权限。本次授权仅作用于当前轮次。'));
        actions.append(responseButton('允许本轮请求的权限','primary',()=>respond(session,pending.id,{permissions:p.permissions||{},scope:'turn'})),responseButton('拒绝权限','',()=>respond(session,pending.id,{permissions:{},scope:'turn'})));
      }else if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)){
        box.append(el('p','','请检查命令或文件变更的内容和路径后决定。'));
        for(const decision of approvalDecisions(p))actions.append(responseButton(decisionLabel(decision),decision==='accept'?'primary':'',()=>respond(session,pending.id,{decision})));
      }else{box.append(el('p','','此请求暂不支持页面答复。可中断当前执行，补充要求后继续。'));}
      actions.append(responseButton('中断当前执行','danger',()=>act(session,'interrupt')));box.append(actions);container.append(box);
    }
  }
  function renderPersistenceNotice(session) {
    let box=$('session-persistence-error');if(!box){box=el('div','notice error');box.id='session-persistence-error';box.setAttribute('role','status');$('session-error').after(box);}
    const messages=[];
    if(session.persistence_error)messages.push('任务状态暂未保存到磁盘，正在重试。agent 保持当前执行状态。');
    if(session.event_log_error)messages.push('事件日志暂未保存，正在重试保留的记录。');
    if(Number.isSafeInteger(session.event_log_dropped_records)&&session.event_log_dropped_records>0)messages.push('文件保存故障期间有 '+session.event_log_dropped_records+' 条历史事件日志未能保留。');
    box.textContent=messages.join('\n');box.hidden=!messages.length;
  }
  function renderTaskActions(session,monitor,ending) {
    const ready=providerAvailable(session.provider||'codex'),failedStart=startupFailed(session),owned=desktopOwned(session),readOnly=state.readOnly||owned;
    renderDesktopEntry(session);
    $('start-session').textContent=monitor?'仅监控':failedStart?'重试启动原任务':session.thread_id?'继续任务':'启动任务';
    $('start-session').disabled=readOnly||monitor||(working(session)&&!claudeDenied(session))||state.actionBusy||!ready;
    $('start-session').hidden=readOnly||monitor||(working(session)&&!claudeDenied(session));$('start-session').className='button primary';$('start-session').title=!ready?'请先检查本机 Agent 连接':failedStart?'在原任务与工作目录重试':'继续当前任务';
    $('interrupt-session').textContent=session.status==='prepared'?'取消待启动任务':'中断当前执行';
    $('interrupt-session').disabled=readOnly||(!working(session)&&session.status!=='prepared')||session.status==='interrupting'||state.actionBusy;
    $('interrupt-session').hidden=readOnly||(!working(session)&&session.status!=='prepared');$('interrupt-session').title='仅中断当前轮次；远端 tmux 任务仍可能运行';
    $('message-form').hidden=readOnly;$('message').disabled=readOnly||monitor;
    $('send-message').disabled=readOnly||monitor||ending||failedStart||state.actionBusy||(['prepared','starting','interrupting','waiting_input','waiting_approval'].includes(session.status)&&!claudeDenied(session))||(['claude','flagscale'].includes(session.provider)&&working(session)&&!claudeDenied(session))||!ready;
    $('send-message').textContent=session.thread_id&&!working(session)?'发送要求并继续原任务':'发送指令';
    $('message-hint').textContent=ending?'本轮结束处理中；修订文字会保留，状态更新后再发送。':monitor?'此任务仅监控，可查看已有 PR、日志或中断执行。':failedStart?ready?'点击「重试启动原任务」继续使用当前任务与工作目录，无需重新创建。':'本机 Agent 暂不可用。完成上方连接检查后可重试启动原任务，无需重新创建。':session.status==='waiting_input'||session.status==='waiting_approval'?'请先处理上方的授权或提问。':session.status==='prepared'?'启动任务后可以发送补充指令。':'执行中可补充指令；本轮结束后可发送修订要求，继续原任务。';
  }
  // BEGIN session message drafts
  const sessionMessageDrafts = new Map();
  let messageDraftOwner = null;
  let messageDraftVersion = 0;
  function messageDraftId(session) {
    return session && session.id !== undefined && session.id !== null ? String(session.id) : null;
  }
  function rememberMessageDraft() {
    if (messageDraftOwner === null) return null;
    const text = $('message').value, previous = sessionMessageDrafts.get(messageDraftOwner);
    if (previous && previous.text === text) return previous;
    const draft = {text,version:++messageDraftVersion};
    sessionMessageDrafts.set(messageDraftOwner,draft);
    return draft;
  }
  function syncMessageDraft(session) {
    const next = messageDraftId(session);
    rememberMessageDraft();
    if (next === messageDraftOwner) return;
    messageDraftOwner = next;
    $('message').value = next === null ? '' : sessionMessageDrafts.get(next)?.text || '';
  }
  async function submitMessage(event) {
    event.preventDefault();
    if (state.readOnly || state.actionBusy) return false;
    const session = current();
    if (!session) return false;
    syncMessageDraft(session);
    const draft = rememberMessageDraft(), text = draft?.text.trim();
    if (!text) return false;
    const id = messageDraftId(session), version = draft.version;
    const sent = await act({...session},'message',{text});
    if (!sent) return false;
    if (messageDraftOwner === id) rememberMessageDraft();
    if (sessionMessageDrafts.get(id)?.version === version) {
      sessionMessageDrafts.set(id,{text:'',version:++messageDraftVersion});
      if (messageDraftOwner === id) $('message').value = '';
    }
    return true;
  }
  // END session message drafts

  function renderDetail() {
    const session=current(),missing=session||state.selectionRevision?'':missingSelectionMessage(selectionTarget);
    syncMessageDraft(session);
    $('selection-notice').textContent=missing;$('selection-notice').hidden=!missing;
    const deleted=!!session?.deleted_at;
    $('session-detail').hidden=!session||deleted;$('deleted-task-detail').hidden=!deleted;$('no-selection').hidden=!!session;
    if(deleted){$('deleted-title').textContent=session.name||labels[session.backend]||session.backend;$('deleted-meta').textContent=[session.branch,session.ssh_alias,providerName(session.provider),'删除于 '+formatTime(session.deleted_at)].filter(Boolean).join(' · ');$('restore-session').hidden=state.readOnly;$('restore-session').disabled=state.actionBusy||!managedTask(session);return;}
    if(!session)return;
    $('delete-session').hidden=state.readOnly||!managedTask(session);$('delete-session').disabled=state.actionBusy||!canDeleteTask(session);$('delete-session').title=desktopOwned(session)&&!session.desktop_lease_released?'等待客户端结束任务并同步后可删除':working(session)?'请先中断当前执行，等待任务停止后再删除':'移入回收站，可恢复';
    renderProvenance(session);
    $('detail-title').textContent=session.name||(labels[session.backend]||session.backend)+' 升级任务';$('detail-status').textContent=statusLabel(session.status,session);$('detail-status').className='pill '+(statuses[session.status]?session.status:'');$('detail-subtitle').textContent=providerName(session.provider)+' · '+(session.goal&&!session.goal.startsWith('自动准备任务：')?session.goal:'按所选设备自动配置，详细要求可查看任务指令。');$('detail-provider').textContent=providerName(session.provider);$('detail-machine').textContent=session.ssh_alias||'待配置';$('detail-seed').textContent=session.remote_workspace||'待配置';$('detail-work-branch').textContent=session.work_branch||'待核对';$('detail-branch').textContent=session.branch+' · '+(session.commit?session.commit.slice(0,12):'待解析');$('detail-worktree').textContent=session.worktree||'准备中';$('detail-thread').textContent=session.thread_id||'启动后创建';
    const policy=taskPolicy(session.backend,session.branch,session),monitor=policy.mode==='monitor';renderPolicy($('detail-policy'),policy);$('message').disabled=monitor;
    const ending=session.approval_cancel_pending&&working(session);
    $('detail-task-notice').textContent=desktopOwned(session)?'此任务已交给 Codex 客户端。请在客户端继续对话、处理授权或中断；看板会同步原任务的状态与输出。远端 tmux 不会因切换客户端停止。':ending?(monitor?'已拒绝操作，本轮正在结束。此任务仅监控已有 PR；此操作不会自动停止远端 tmux。':'已拒绝操作，本轮正在结束。请等待状态更新后，在下方填写修订要求并发送，继续原任务。此操作不会自动停止远端 tmux。'):monitor?'仅监控已有 PR；下方为停止主动适配时的历史记录。验收结果请在「分支验收监控」中查看，历史阶段记录不代表 Gate 验收通过。':'本轮对话结束后仍可继续任务。可在下方发送修订要求，继续原任务；轮次结束不会自动停止远端 tmux。验收结果请在「分支验收监控」中查看，任务状态本身不代表 Gate 通过。';
    $('detail-progress-title').textContent=monitor?'历史任务记录':session.progress_warning?'上次有效进度摘要':'当前进度摘要';
    const progressWarning=progressWarningText(session);$('detail-progress-warning').textContent=progressWarning;$('detail-progress-warning').hidden=!progressWarning;
    renderTaskActions(session,monitor,ending);
    $('prompt-preview').hidden=!session.prompt;$('detail-prompt').textContent=session.prompt||'';
    const progress=sessionProgress(session),plan=Array.isArray(session.plan)?session.plan:[],planNote=monitor?'历史任务计划 · '+(planMeta(session)||'记录时间未知'):planMeta(session);$('detail-progress').hidden=!progress&&!plan.length&&!planNote;$('detail-progress-summary').textContent=progress;$('detail-progress-summary').hidden=!progress;$('detail-plan-meta').textContent=planNote;$('detail-plan-meta').hidden=!planNote;$('detail-plan').replaceChildren();$('detail-plan').hidden=!plan.length;for(const step of plan)$('detail-plan').append(el('li','',planStepText(step.status,monitor)+' · '+step.step));
    if(session.provider==='flagscale'&&!startupFailed(session))$('message-hint').textContent=working(session)?'FlagScale Agent 正在执行；本轮结束或中断后可跟进，继续使用同一工作目录。':'跟进继续使用同一工作目录。';
    if(session.provider==='claude'&&!startupFailed(session)){
      if(claudeDenied(session))$('message-hint').textContent='请先核对 Claude 工具权限配置，再发送要求或继续原任务。';
      else if(working(session))$('message-hint').textContent='Claude 正在执行；等待本轮结束或中断当前轮后可发送跟进。';
    }
    $('session-error').hidden=!session.error;$('session-error').textContent=errorMessage(session.error);renderPersistenceNotice(session);renderPending(session);renderEvents(session);renderEventHistory(session);
  }
  async function refresh(quiet=false,force=false) {
    if(state.refreshPromise){if(!force)return state.refreshPromise;await state.refreshPromise;}
    const revision=state.sessionRevision,profileRevision=state.profileRevision;state.fetching=true;
    state.refreshPromise=(async()=>{
    try{const data=await request(API);if(revision!==state.sessionRevision)return;state.sessions=Array.isArray(data.sessions)?data.sessions:[];state.deletedSessions=Array.isArray(data.deleted_sessions)?data.deleted_sessions:[];state.policies=data.backend_task_policies&&typeof data.backend_task_policies==='object'?data.backend_task_policies:{};if(profileRevision===state.profileRevision&&!state.sshSyncBusy){state.profiles=Array.isArray(data.machine_profiles)?data.machine_profiles:[];state.taskDevices=Object.prototype.hasOwnProperty.call(data,'task_devices')?(Array.isArray(data.task_devices)?data.task_devices:[]):null;renderSshSync(data.ssh_config_sync);}state.available=!!data.available;state.providers=data.providers&&typeof data.providers==='object'?data.providers:{};renderProviderSettings(data.agent_settings);if(data.agent_settings_by_provider?.flagscale)renderFlagscaleSettings(data.agent_settings_by_provider.flagscale);if(!state.selectionRevision&&selectionTarget.session&&state.deletedSessions.some(item=>String(item.id)===selectionTarget.session)){state.view='trash';state.showHistory=false;}state.selected=selectSessionId([...prioritizedSessions(state.sessions),...state.deletedSessions],state.selected,state.selectionRevision?{}:selectionTarget);showProfiles();applyRequestedProfile();renderHealth(data.health);renderList();renderDetail();$('sync-status').textContent='已更新 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});checkButtons();if(!quiet)notice('global-notice','');}
    catch(error){$('sync-status').textContent='连接失败，将自动重试';notice('global-notice',error.message,true);}finally{state.fetching=false;}
    })();
    try{await state.refreshPromise;}finally{state.refreshPromise=null;}
  }
  async function act(session, action, body={}) {
    if(state.readOnly||!session||session.deleted_at||state.actionBusy)return;
    if(action==='desktop'&&!desktopEligible(session)){notice('session-notice','请先成功启动原 Codex 任务并建立有效会话，再在客户端继续。',true);return false;}
    if(desktopOwned(session)&&action!=='desktop'){notice('session-notice','此任务已交给 Codex 客户端，请在客户端继续；看板仅同步状态。',true);return false;}
    if(['start','message'].includes(action)&&taskPolicy(session.backend,session.branch,session).mode==='monitor'){notice('session-notice','已有 PR · 仅监控，无法启动或发送适配指令。',true);return false;}
    if(['start','message'].includes(action)&&!providerAvailable(session.provider||'codex')){notice('session-notice','所选 Agent 暂不可用，请先完成上方连接检查，再继续原任务。',true);return false;}
    state.actionBusy=true;renderDetail();notice('session-notice','');
    try{
      const result=await post(API+'/'+encodeURIComponent(session.id)+'/'+action,body);
      if(action==='desktop'){
        const original=result.session;
        if(!original||String(original.id)!==String(session.id))throw new Error('客户端返回的任务与当前任务不一致，请刷新后核对。');
        state.sessions=state.sessions.map(item=>String(item.id)===String(session.id)?{...item,...original}:item);state.pendingKey='';
      }
      await refresh(true);
      if(action==='desktop'){
        if(result.desktop_opened===false)notice('session-notice',(errorMessage(result.desktop_open_error)||'Codex 客户端暂时无法打开。')+'\n原任务已交给客户端，可再次点击「在 Codex 中继续」重试打开。',true);
        else notice('session-notice','已在 Codex 客户端打开原任务。看板继续同步状态，远端 tmux 不会停止。');
      }
      return true;
    }catch(error){notice('session-notice',error.message,true);return false;}finally{state.actionBusy=false;renderDetail();}
  }
  function openDeleteDialog() {
    const session=current();if(state.actionBusy||!canDeleteTask(session))return;
    state.deleteTarget=String(session.id);$('delete-task-name').textContent=session.name||[labels[session.backend]||session.backend,session.branch,session.ssh_alias].filter(Boolean).join(' · ');
    $('delete-dialog').showModal();$('cancel-delete').focus();
  }
  async function manageTask(action,id) {
    if(state.readOnly||state.actionBusy||!['delete','restore'].includes(action))return false;
    const session=[...state.sessions,...state.deletedSessions].find(item=>String(item.id)===String(id));
    if(!managedTask(session)||action==='delete'&&!canDeleteTask(session)||action==='restore'&&!session.deleted_at)return false;
    const selectionRevision=state.selectionRevision;
    state.actionBusy=true;renderDetail();
    try{
      const result=await post(API+'/'+encodeURIComponent(id)+'/'+action,{});
      if(String(result.id)!==String(id))throw new Error('任务记录不匹配，请刷新后核对。');
      state.sessionRevision++;
      state.sessions=state.sessions.filter(item=>String(item.id)!==String(id));state.deletedSessions=state.deletedSessions.filter(item=>String(item.id)!==String(id));
      (action==='delete'?state.deletedSessions:state.sessions).unshift(result);
      if(state.selectionRevision===selectionRevision){
        state.selectionRevision++;state.selected=String(id);state.pendingKey='';state.eventsKey='';state.view=action==='delete'?'trash':'all';state.showHistory=action==='restore';state.search='';state.statusFilter='';state.agentFilter='';
        for(const field of ['task-search','task-status','task-agent'])$(field).value='';
      }
      await refresh(true,true);renderList();notice('global-notice',action==='delete'?'任务已移入回收站，可点击「恢复任务」撤销。':'任务已恢复，可继续查看和管理。');return true;
    }catch(error){notice('global-notice',error.message,true);return false;}finally{state.actionBusy=false;renderDetail();}
  }
  async function create(start) {
    if(state.readOnly||state.creating||state.checking)return;
    let body;try{body=fields();if(!providerAvailable()&&(!$('custom-settings').checked||start||['claude','flagscale'].includes(body.provider)))throw new Error('请先完成所选 Agent 的本机配置。');}catch(error){notice('form-notice',error.message,true);return;}
    const profile=pickerProfiles().find(item=>String(item.id)===String(body.profile_id));
    if(taskPolicy(body.backend||profile?.backend||'',body.branch).mode==='monitor'){checkButtons();notice('form-notice','已有 PR · 仅监控，无需创建新的适配任务。',true);return;}
    if(!$('create-form').reportValidity())return;state.creating=true;checkButtons();
    try{
      if(!body.automatic&&state.checkedKey!==checkKey()&&!await checkMachine())return;
      body=fields();notice('form-notice',body.automatic?'正在准备所选设备、远端工作目录与验收环境…':start?'正在创建独立工作目录并启动适配 agent…':'正在创建独立工作目录…');
      const payload={...body,start};if(!body.automatic)payload.require_preflight=true;
      const result=await post(API,payload),session=result.session||result;state.selectionRevision++;state.selected=String(session.id);state.pendingKey='';state.eventsKey='';state.view='active';state.showHistory=false;state.search='';state.statusFilter='';state.agentFilter='';for(const field of ['task-search','task-status','task-agent'])$(field).value='';await refresh(true);$('new-task').open=false;
      notice('form-notice',body.automatic?'任务已下发，设备与环境准备进展可在任务区查看。':start?'任务已下发。agent 将跟进适配、验收与归档，可在监控页查看进展。':'任务已创建。可在右侧启动执行。');
      const destination=monitorUrl(body.branch,session.id);$('monitor-after-start').href=destination;$('monitor-after-start').hidden=!start;
      if(start&&$('auto-monitor').checked){window.location.assign(destination);return;}if(innerWidth<741)$('session-detail').scrollIntoView({behavior:'smooth',block:'start'});
    }catch(error){notice('form-notice',String(error.message||'设备或环境准备失败，请稍后重试。').slice(0,500),true);}finally{state.creating=false;checkButtons();}
  }
  $('custom-settings').addEventListener('change',configureTaskMode);
  $('sync-ssh').addEventListener('click',syncMachineSource);
  // BEGIN task management controls
  for(const view of ['active','all','trash'])$('view-'+view).addEventListener('click',()=>setTaskView(view));
  for(const [id,key,event] of [['task-search','search','input'],['task-status','statusFilter','change'],['task-agent','agentFilter','change']])$(id).addEventListener(event,()=>{state[key]=$(id).value;selectVisibleTask();});
  $('delete-session').addEventListener('click',openDeleteDialog);
  $('cancel-delete').addEventListener('click',()=>{$('delete-dialog').close();state.deleteTarget=null;});
  $('delete-dialog').addEventListener('close',()=>{state.deleteTarget=null;});
  $('confirm-delete').addEventListener('click',()=>{const id=state.deleteTarget;$('delete-dialog').close();state.deleteTarget=null;manageTask('delete',id);});
  $('restore-session').addEventListener('click',()=>manageTask('restore',current()?.id));
  // END task management controls
  function applyProfileSelection(){const profile=selectedTaskProfile(),connection=profile?.ssh_connection||{};$('backend').value=labels[profile?.backend]?profile.backend:'';$('ssh-alias').value=profile?.ssh_alias||'';$('remote-workspace').value=profile?.remote_workspace||'';$('model-paths').value=Object.keys(profile?.model_paths||{}).length?JSON.stringify(profile.model_paths,null,2):'';$('profile-label').value=profile?.label||'';$('connection-mode').value=profile?.ssh_connection?'direct':'alias';$('ssh-host').value=connection.host||'';$('ssh-user').value=connection.user||'';$('ssh-port').value=connection.port||22;$('identity-file').value=connection.identity_file||'';$('jump-alias').value=connection.jump_alias||'';connectionMode();invalidateCheck();showProfileGuidance();}
  function applyRequestedProfile(){
    if(profileLinkHandled||!requestedProfile||state.readOnly||state.profileRenderPending)return;
    profileLinkHandled=true;
    const profile=pickerProfiles().find(item=>String(item.id)===requestedProfile&&taskDeviceSupported(item));
    if(!profile){notice('form-notice','链接中的设备已不可用或尚未采集，请到设备资源页刷新后重新选择。',true);return;}
    $('profile').value=String(profile.id);applyProfileSelection();$('new-task').open=true;
  }
  $('profile').addEventListener('change',()=>{profileLinkHandled=true;applyProfileSelection();});
  $('profile').addEventListener('blur',()=>{if(state.profileRenderPending){showProfiles();applyRequestedProfile();checkButtons();}});
  $('connection-mode').addEventListener('change',()=>{$('profile').value='';$('ssh-alias').value='';connectionMode();invalidateCheck();showProfileGuidance();});
  for(const id of ['backend','branch','ssh-alias','ssh-host','ssh-user','ssh-port','identity-file','jump-alias','remote-workspace','model-paths'])for(const event of ['input','change'])$(id).addEventListener(event,invalidateCheck);
  $('branch').addEventListener('input',()=>{state.branchEdited=true;$('monitor-link').href=monitorUrl($('branch').value);});
  $('branch-choice').addEventListener('change',branchChoiceChanged);
  $('reload-branches').addEventListener('click',loadBranchOptions);
  $('save-profile').addEventListener('click',async()=>{if(state.readOnly||state.creating||state.checking||!$('custom-settings').checked)return;state.checking=true;checkButtons();try{await saveConnection();invalidateCheck();notice('form-notice','连接配置已保存在本机。启动适配任务前请检查验证环境。');}catch(error){notice('form-notice',error.message,true);}finally{state.checking=false;checkButtons();}});
  $('check-machine').addEventListener('click',()=>checkMachine());
  $('create-form').addEventListener('submit',event=>{event.preventDefault();create(true);});$('create-only').addEventListener('click',()=>create(false));
  $('desktop-session').addEventListener('click',()=>act(current(),'desktop'));
  $('start-session').addEventListener('click',()=>act(current(),'start'));$('interrupt-session').addEventListener('click',()=>act(current(),'interrupt'));
  $('message').addEventListener('input',rememberMessageDraft);
  $('message-form').addEventListener('submit',submitMessage);
  function renderHealth(health) {
    if(health?.providers)state.providers=health.providers;
    else if(health&&Object.prototype.hasOwnProperty.call(health,'available'))state.providers.codex={...state.providers.codex,...health};
    const provider=$('agent-provider').value,name=providerName(provider),info=health?.providers?.[provider]||state.providers[provider]||(provider==='codex'?health:null);
    const available=providerAvailable(provider);
    const apiProvider = ['claude','flagscale'].includes(provider);
    $('health-status').textContent=!available?(apiProvider&&info?.available&&!info.configured?name+' 需要配置 API Key':!apiProvider&&info?.authenticated===false?'Codex 尚未登录':info?.error?name+' 连接检查失败':'本机 '+name+' 程序不可用'):apiProvider?name+' API Key 已配置':info?.authenticated===true?'Codex 已登录，可启动任务':'Codex 已找到，登录待检查';
    $('health-check').textContent=apiProvider?'检查 '+name+' 连接':'检查 Codex 登录';
    if(apiProvider)$('health-note').textContent=info?.error||[info?.version?'版本 '+info.version:'Agent 待检查','Key 保存状态不代表 API 已验证','任务保存在本机'].join(' · ');
    else $('health-note').textContent=info?.error||[info?.version,info?.authenticated===true?'已登录':info?.authenticated===false?'请在本机登录':'登录待检查','任务保存在本机'].filter(Boolean).join(' · ');
  }
  $('older-events').addEventListener('click',loadOlderEvents);
  async function checkAgentHealth(){
    if(state.readOnly)return;
    const button=$('health-check');button.disabled=true;$('health-note').textContent='正在检查本机 agent 可用性…';
    try{const health=await request('/api/codex-health');state.available=!!health.available;renderHealth(health);}
    catch(error){const provider=$('agent-provider').value;state.providers[provider]={...state.providers[provider],available:false,error:error.message||'Agent 连接检查失败'};renderHealth(null);}
    finally{button.disabled=false;checkButtons();renderDetail();}
  }
  $('health-check').addEventListener('click',checkAgentHealth);
  async function initialize() {
    try {
      const capabilities = await request('/api/capabilities');
      state.readOnly = capabilities.read_only === true;applyMachineCapabilities(capabilities);
      if(!state.readOnly&&state.machineSource==='jumpserver'&&state.jumpserverSettings){try{acceptMachineSync(await request('/api/jumpserver'));}catch(error){state.sshSyncManual={status:'error',error:error.message};renderSshSync();}}
      $('access-shares-link').hidden=capabilities.access_shares!==true;
      $('devices-link').hidden=capabilities.devices!==true;
      $('shared-access-mode').hidden=capabilities.shared_access!==true;
      $('share-logout').hidden=capabilities.shared_access!==true;
      if (capabilities.multi_project) projectId = projectId || capabilities.project_id;
      $('devices-link').href=projectUrl('/devices');
      if (!params.get('branch') && !state.branchEdited && capabilities.default_branch) $('branch').value = capabilities.default_branch;
      renderBranchOptions();
      if ((capabilities.project_label || capabilities.label)) {
        document.title = 'Backend 升级任务 · ' + (capabilities.project_label || capabilities.label);
      }
      $('overview-link').hidden = !capabilities.multi_project;
      const workflowLink = document.querySelector('.toplinks a[href="/workflow"]');
      if (workflowLink) { workflowLink.href = projectUrl('/workflow'); workflowLink.hidden = capabilities.workflow === false; }
      $('monitor-link').href = monitorUrl($('branch').value);
      if (capabilities.engine === 'sglang') {
        $('remote-workspace').placeholder = '例如：/workspace/sglang-plugin-FL';
        $('goal').placeholder = '跟进 SGLang backend 的适配，运行仓库真实测试并收集验收证据。';
        $('auto-monitor').closest('label').nextElementSibling.textContent = 'agent 会依据 SGLang 仓库的真实测试和 CI 跟进适配。分支未配置 Gate 时会明确报告；CI 与 Gate 分别判断。';
      }
      if (capabilities.multi_project) {
        const data = await request('/api/projects');
        for (const item of data.projects || []) { const option = el('option','',item.label); option.value = item.id; $('project-select').append(option); }
        $('project-select').value = capabilities.project_id; $('project-picker').hidden = false;
        $('project-select').addEventListener('change', () => { const url=new URL('/tasks',location.href);url.searchParams.set('project',$('project-select').value);location.assign(url.href); });
      }
    } catch (error) { notice('global-notice',error.message,true); }
    configureTaskMode();if(!state.readOnly)loadBranchOptions();await refresh();if(!state.readOnly)$('new-task').open=!!requestedProfile||location.hash==='#new-task'||!(state.sessions.length||state.deletedSessions.length);
    try{const settings=await request('/api/agent-settings');renderProviderSettings(settings.settings||settings);}
    catch(_){$('agent-provider').querySelector('option[value="claude"]').disabled=true;}
    try{const settings=await request('/api/agent-settings?provider=flagscale');renderFlagscaleSettings(settings.settings||settings);}
    catch(_){$('agent-provider').querySelector('option[value="flagscale"]').disabled=true;}
    providerChanged();if(location.hash==='#new-task')focusNewTask();
  }
  function focusNewTask(){if(state.readOnly)return;const panel=$('new-task');panel.open=true;panel.scrollIntoView({behavior:'smooth',block:'start'});$('profile').focus({preventScroll:true});}
  $('new-task-link').addEventListener('click',()=>focusNewTask());
  function onHashChange(){if(location.hash==='#new-task')focusNewTask();}
  window.addEventListener('hashchange',onHashChange);
  $('configure-agent').addEventListener('click',()=>{if(state.readOnly)return;const provider=$('agent-provider').value;if(!['claude','flagscale'].includes(provider))return;const panel=$(provider+'-settings-panel');panel.open=true;const input=$(provider+'-api-key');input.focus({preventScroll:true});panel.scrollIntoView({behavior:'smooth',block:'start'});});
  async function logoutShare(){
    const button=$('share-logout');if(button.disabled)return;button.disabled=true;
    try{const response=await fetch('/api/share-logout',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'Content-Type':'application/json'},body:'{}'});if(!response.ok)throw new Error('退出管理未完成，请重试');location.replace('/');}
    catch(error){notice('global-notice',error.message,true);button.disabled=false;}
  }
  $('share-logout').addEventListener('click',logoutShare);
  initialize();const timer=setInterval(taskTick,3000);document.addEventListener('visibilitychange',taskTick);
  return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',taskTick);window.removeEventListener('hashchange',onHashChange);};
}
