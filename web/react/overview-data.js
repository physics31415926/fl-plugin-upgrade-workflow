export const labels={merged:'已合入',open:'待合入',draft:'草稿',closed:'已关闭',pending:'待合入',unknown:'未知',passed:'通过',recorded_pass:'验收记录',failed:'失败',running:'运行中',missing:'无证据',stale:'证据过期',partial:'部分通过',cancelled:'已取消',skipped:'跳过',reference:'PR 记录'};
export const taskLabels={prepared:'待启动',starting:'正在启动',running:'执行中',waiting_approval:'等待授权',waiting_input:'等待回答',interrupting:'正在中断',completed:'本轮结束',interrupted:'已中断',failed:'本轮异常',disconnected:'连接中断'};
export function appUrl(path,project,branch){const url=new URL(path.replace(/^\/+/,''),location.href);if(project)url.searchParams.set('project',project);if(branch)url.searchParams.set('branch',branch);return url.href;}
export function engineName(engine){return {sglang:'SGLang',vllm:'vLLM'}[engine]||engine||'Monitor';}
export function normalize(value){return {success:'passed',failure:'failed',error:'failed',queued:'running',in_progress:'running'}[value]||value||'unknown';}
export function effectiveCi(backend,head){const ci=backend.ci||{},status=normalize(ci.status);return status==='passed'&&ci.scope==='branch'&&ci.commit&&head&&ci.commit!==head?'stale':status;}
export function hasAcceptanceRecord(backend){return Array.isArray(backend.acceptance_records)&&backend.acceptance_records.some(record=>['passed','partial'].includes(record?.status));}
export function rawGateStatus(backend,head){const gate=backend.gate||{},status=normalize(gate.status);return ['passed','recorded_pass'].includes(status)&&!gate.tree_matches_head&&gate.latest_commit&&head&&gate.latest_commit!==head?'stale':status;}
export function effectiveGate(backend,head){const primary=backend.acceptance;if(primary&&['passed','partial','failed','pending','missing','reference','unknown'].includes(primary.status))return primary.status;if(hasAcceptanceRecord(backend))return 'passed';return rawGateStatus(backend,head);}
export function acceptanceResult(backend,head){
    const primary=backend.acceptance;
    if(primary&&['passed','partial','failed','pending','missing','reference','unknown'].includes(primary.status))return primary;
    const record=(backend.acceptance_records||[]).find(item=>['passed','partial'].includes(item?.status));
    if(record)return {...record,status:'passed',source:'local_record',summary:[record.summary,record.scope].filter(Boolean).join(' · ')};
    return {status:rawGateStatus(backend,head),source:'current_gate',summary:backend.gate?.detail||'尚无逐项验收结果',pr_number:backend.pr?.number,pr_url:backend.pr?.url};
  }
export function acceptanceText(status){return {passed:'通过',recorded_pass:'通过 · 验收记录',partial:'部分通过',failed:'未通过',pending:'待验收',missing:'暂无结果',reference:'PR 记录',unknown:'待确认',stale:'证据过期'}[status]||'待确认';}
export function acceptanceSource(result){return {pr_description:'PR 测试说明',local_record:'本地验收记录',current_gate:'逐项 Gate',pr_reference:'PR 记录'}[result.source]||'验收记录';}
export function timeText(value){if(!value)return '尚未采集';const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{hour12:false}):'时间未知';}
export function collectionMessage(data){
    const state=data.collection;if(!state)return '每 15 秒读取 · 每分钟采集';
    if(state.has_snapshot===false)return state.error?'首次采集未完成，可重试':'首次采集中…';
    if(state.refreshing)return '显示上次采集结果 · 后台更新中';
    if(state.error)return '后台更新未完成 · 保留上次采集结果';
    if(state.stale)return '显示上次采集结果 · 等待后台更新';
    return state.cached?'已显示缓存结果 · 每 15 秒读取':'每 15 秒读取 · 每分钟采集';
  }
export async function request(url,options={}){const response=await fetch(url,{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(90000),...options});const value=await response.json();if(!response.ok)throw new Error(value.error||'读取失败（HTTP '+response.status+'）');return value;}
export function exportAvailable(card){
    return !!card.snapshot&&card.snapshot.branch===card.branch&&card.snapshot.collection?.has_snapshot!==false&&Array.isArray(card.snapshot.backends);
  }
  export function exportProjects(cards){
    return [...cards.values()].map(card=>{
      const project={id:card.project.id,label:card.project.label,branch:card.branch};
      if(!exportAvailable(card))return {...project,unavailable:true};
      const data=card.snapshot;
      return {...project,engine:data.engine||card.project.engine,version:data.upstream_version||data.vllm_version,head:data.head,head_url:data.head_url,observed_at:data.observed_at,
        stale:data.collection?.stale===true,refreshing:data.collection?.refreshing===true||card.busy,
        hasError:!!(card.exportReadError||data.collection?.error||data.errors?.length),
        backends:data.backends.map(backend=>{
          const result=acceptanceResult(backend,data.head);
          const blocks=(items,headings=false)=>(Array.isArray(items)?items:[]).filter(block=>block?.type==='table'&&Array.isArray(block.rows)||headings&&block?.type==='heading').map(block=>block.type==='heading'?{type:'heading',text:block.text}:{type:'table',rows:block.rows});
          return {id:backend.id,label:backend.label,
            pr:backend.pr?{number:backend.pr.number,title:backend.pr.title,url:backend.pr.url}:null,
            integration:normalize(backend.integration?.status),ci:effectiveCi(backend,data.head),ci_url:backend.ci?.url,
            acceptance:{status:result.status,source:result.source,summary:result.summary,pr_url:result.pr_url||backend.pr?.url,pr_number:result.pr_number||backend.pr?.number,
              rows:(Array.isArray(result.rows)?result.rows:[]).filter(row=>row&&typeof row==='object').map(row=>({label:row.label,configuration:row.configuration,result:row.result,status:row.status})),
              rows_total:result.rows_total,rows_truncated:result.rows_truncated,
              description_blocks:blocks(result.description_blocks,true),acceptance_tables:blocks(result.acceptance_tables)}};
        })};
    });
  }
export function isActiveTask(task) {
    return !!task && !task.historical && ["prepared","starting","running","waiting_approval","waiting_input","interrupting"].includes(task.status);
  }
