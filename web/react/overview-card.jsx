import React,{useRef,useLayoutEffect,useState} from 'react';
import { CaseSourceNote } from './case-source-note.jsx';
import {appUrl,labels,normalize,taskLabels,timeText,engineName,effectiveCi,effectiveGate,acceptanceResult,acceptanceText,acceptanceSource,isActiveTask} from './overview-data';

function github(url,pr=false){try{const u=new URL(url);return u.protocol==='https:'&&u.hostname==='github.com'&&!u.username&&!u.password&&(!pr||/^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(u.pathname))?u.href:null;}catch{return null;}}
function Link({url,children,...rest}){return <a href={url} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a>;}
function Badge({status,text}){const s=normalize(status);return <span className={'pill '+(Object.hasOwn(labels,s)?s:'unknown')}>{text||labels[s]||'未知'}</span>;}

function AcceptanceDialog({result:r,label,opener,close}){
  const ref=useRef(null);
  useLayoutEffect(()=>{const dialog=ref.current;if(dialog.showModal)dialog.showModal();else dialog.setAttribute('open','');return ()=>{if(opener.isConnected)opener.focus();};},[opener]);
  const rows=(Array.isArray(r.rows)?r.rows:[]).filter(row=>row&&typeof row==='object').slice(0,100);
  const blocks=Array.isArray(r.description_blocks)?r.description_blocks.slice(0,4000):r.acceptance_tables||[];
  return <dialog ref={ref} className="acceptance-dialog" aria-label={label+' · 验收明细'} onCancel={e=>{e.preventDefault();close();}} onClose={close}>
    <div className="acceptance-dialog-head"><h2>{label} · 验收明细</h2><button type="button" className="dialog-close" autoFocus onClick={close}>关闭</button></div><p>{r.summary||'尚无验收摘要'}</p><p>{r.source==='pr_description'?'来源：PR 作者报告，测试版本与覆盖范围以原 PR 为准。':`来源：${acceptanceSource(r)}，测试版本与范围见原始记录。`}</p>
    {rows.length?<><div className="acceptance-table-wrap"><table><caption>{r.source==='pr_description'?'PR 作者报告的验收明细':'已有验收记录'}</caption><thead><tr><th scope="col">验收项</th><th scope="col">结果</th></tr></thead><tbody>{rows.map((row,i)=><tr key={i}><td>{row.label||'验收项'}{row.configuration&&<div>{row.configuration}</div>}</td><td><span>{row.result||acceptanceText(row.status)}</span></td></tr>)}</tbody></table></div>{(r.rows_truncated||Number(r.rows_total)>rows.length)&&<p>当前展示 {rows.length} 条{Number.isInteger(r.rows_total)&&r.rows_total>rows.length?` / 共 ${r.rows_total} 条`:''}；完整范围请查看原 PR。</p>}</>:<p className="empty">暂无可识别的验收表格。可查看原 PR，或在分支详情中查看本地记录与逐项结果。</p>}
    {!!blocks.length&&<details className="pr-description"><summary>展开 PR 补充记录</summary><h3>PR 描述记录</h3><p>按原文顺序保留环境、测试、补充验证和限制说明，不额外计入通过数量。敏感信息已隐藏，代码块请查看原 PR。</p>{blocks.map((b,i)=>b?.type==='heading'?<h4 key={i}>{b.text}</h4>:b?.type==='paragraph'?<p key={i}>{b.text}</p>:b?.type==='table'&&Array.isArray(b.rows)?<div className="acceptance-table-wrap" key={i}><table><tbody>{b.rows.slice(0,1000).map((cells,j)=>Array.isArray(cells)&&<tr key={j}>{cells.slice(0,24).map((c,k)=>j===0?<th key={k} scope="col">{String(c||'')}</th>:<td key={k}>{String(c||'')}</td>)}</tr>)}</tbody></table></div>:null)}</details>}
    {github(r.pr_url,true)&&<Link className="original-pr" url={github(r.pr_url,true)}>{r.pr_number?`查看原 PR #${r.pr_number} ↗`:'查看原 PR ↗'}</Link>}
  </dialog>;
}
function Tasks({card:c,ro}){
  if(c.taskError)return <div className="empty">{c.taskError}</div>;if(!c.tasks)return null;
  const tasks=c.tasks.filter(t=>t.branch===c.branch&&isActiveTask(t));if(ro&&!tasks.length)return null;
  return <><h3>适配任务</h3>{!tasks.length&&<div className="empty">此分支暂无活跃任务</div>}{tasks.slice(0,6).map(t=>{
    const backend=c.snapshot?.backends?.find(b=>b.id===t.backend)?.label||({corex:'iluvatar / 天数智芯',iluvatar:'iluvatar / 天数智芯'}[t.backend])||t.backend,title=backend+' · '+(taskLabels[t.status]||t.status||'状态未知'),native=t.source==='codex_native',summary=t.progress_summary||t.last_agent_message||t.error||'等待任务进展记录';
    return <div className="task" key={t.id}>{t.stale&&<Badge status="stale" text="等待新状态"/>}{!ro&&!!t.pending_requests?.length&&<Badge status="running" text={'待处理 '+t.pending_requests.length}/>}<div className="task-copy">{!ro&&t.controllable!==false?<a href={appUrl('sessions?session='+encodeURIComponent(t.id),c.project.id,t.branch)}>{title}</a>:<strong>{title}</strong>}<p>{native?'Codex 原生子会话 · 只读跟踪':(({claude:'Claude',flagscale:'FlagScale Agent'}[t.provider]||'Codex')+' 看板任务')}</p>{!ro&&<><p>{summary}</p>{native&&<details><summary>查看最新进展</summary><pre>{summary}</pre>{(t.plan||[]).slice(0,12).map((step,i)=><p key={i}>{step.status||''} · {step.step||step.text||''}</p>)}</details>}</>}{t.updated_at&&<p>任务更新 {timeText(t.updated_at)}</p>}</div></div>;
  })}{tasks.length>6&&<div className="empty">另有 {tasks.length-6} 个任务</div>}</>;
}
export function ProjectCard({card:c,model:m}){
  const [dialog,setDialog]=useState(null),{project:p,branch,data,snapshot:d}=c, ro=m.state.readOnly;
  const backends=[...(d?.backends||[])].sort((a,b)=>(a.id!=='cuda')-(b.id!=='cuda')||String(a.label||a.id).localeCompare(String(b.label||b.id),'en',{sensitivity:'base'}));
  const head=d?.head, coverage=backends.find(b=>b.gate?.total)?.gate;
  const version=d?.upstream_version||d?.vllm_version,engine=engineName(data?.engine||p.engine)+(d?(version?' '+version:' · 版本未识别'):data?.collection?.has_snapshot===false?(data.collection.error?' · 等待采集':' · 采集中'):c.error?' · 版本未识别':' · 读取中');
  const messages=c.error?[c.error+(d?'；保留此分支上次采集结果。':'')]:[...(data?.errors||[]),data?.collection?.error].filter(Boolean);
  const counts=[backends.filter(b=>b.integration?.status==='merged').length,backends.filter(b=>effectiveCi(b,head)==='passed').length,backends.filter(b=>['passed','recorded_pass'].includes(effectiveGate(b,head))).length];
  const branchId='branch-'+p.id;
  return <article className={'project '+p.engine} aria-busy={c.busy}><div className="project-head"><div className="project-title"><h2>{p.label}</h2><span className="engine" title={d?'升级目标版本来自所选分支 pyproject.toml 的依赖声明':undefined}>{engine}</span></div>
    <div className="controls"><div className="field"><label htmlFor={branchId}>目标分支</label><select id={branchId} aria-label={p.label+' 目标分支'} disabled={c.busy} value={branch} onChange={e=>m.action(c,e.target.value)}>{c.options.map(b=><option key={b} value={b}>{b}</option>)}</select></div>
    <div className="control-actions"><button className="button" type="button" title="重新采集此分支的 PR、CI 和验收结果" aria-label={p.label+' 刷新状态'} aria-busy={c.busy} disabled={c.busy} onClick={()=>m.action(c)}>{c.busy?'刷新中…':'刷新状态'}</button></div></div>
    <div className="meta">{d?<>{github(d.head_url)?<Link url={github(d.head_url)} title={head}>HEAD {String(head||'').slice(0,10)}</Link>:<span className="mono" title={head}>HEAD {String(head||'未知').slice(0,10)}</span>}<span>采集于 {timeText(d.observed_at)}</span></>:data?.collection?.has_snapshot===false&&<span>尚无历史采集结果</span>}</div><p className="card-feedback" role="status" aria-live="polite">{c.message}</p></div>
    <div className="metrics">{['代码合入','适配 CI 通过','验收通过'].map((label,i)=><div className="metric" key={label}><span>{label}</span><strong>{d?`${counts[i]} / ${backends.length}`:'—'}</strong></div>)}</div><div className="collection">{coverage&&<span>逐项覆盖 {coverage.total} 场景 · {coverage.requests_total} 请求 / backend</span>}</div><div className="notice" hidden={!messages.length} role="status">{messages.join('；')}</div>
    <CaseSourceNote discovery={data?.case_discovery}/>
    <div className="table-wrap"><table><thead><tr>{['Backend / PR','代码合入','适配 CI','验收结果'].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead><tbody>{!d?<tr><td className="empty" colSpan={4}>{c.error?'此分支尚无可显示的采集结果，请刷新重试。':data?.collection?.has_snapshot===false?(data.collection.error?'首次采集未完成，请稍后重试。':'首次采集中，完成后自动显示适配进展。'):`正在读取 ${branch} 的适配进展…`}</td></tr>:backends.map(b=>{const r=acceptanceResult(b,head),label=b.label||b.id;return <tr key={b.id} data-backend={b.id}><td><strong>{label}</strong>{github(b.pr?.url)?<Link className="pr" url={github(b.pr.url)}>PR #{b.pr.number}</Link>:<span className="pr">{b.ci_enabled?'CI 已启用':'CI 未启用'}</span>}</td><td title={b.integration?.detail}><Badge status={b.integration?.status}/></td><td title={b.ci?.detail}><Badge status={effectiveCi(b,head)}/></td><td title={[acceptanceSource(r),r.title,r.summary].filter(Boolean).join(' · ')}><button className="acceptance-open" aria-haspopup="dialog" aria-label={label+' 验收结果：'+acceptanceText(r.status)+'，查看表格'} type="button" onClick={e=>setDialog({result:r,label,opener:e.currentTarget})}><Badge status={r.status} text={acceptanceText(r.status)}/><span className="acceptance-more">查看表格</span></button>{r.summary&&<div className="acceptance-summary">{r.summary}</div>}</td></tr>})}</tbody></table></div>
    <div className="tasks"><Tasks card={c} ro={ro}/></div><div className="project-footer"><a className="button" href={appUrl('monitor',p.id,branch)}>查看分支进展</a></div>{dialog&&<AcceptanceDialog {...dialog} close={()=>setDialog(null)}/>}</article>;
}
