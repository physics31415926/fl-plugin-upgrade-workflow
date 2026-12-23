import React, {useCallback, useEffect, useState} from 'react';

const names = {idle:'未启动', pending:'待运行', preparing:'准备中', queued:'排队中', running:'运行中', passed:'通过', completed:'完成', failed:'失败', blocked:'阻塞', paused:'已暂停', pausing:'暂停中', cancelling:'取消中', cancelled:'已取消', simulated:'模拟完成（未验收）', skipped:'跳过', ready_for_integration:'待汇合验收'};
export const safe = value => value == null || value === '' ? '—' : String(value);
export const stateName = value => names[String(value || '').toLowerCase()] || safe(value);
export function Pill({value, label=stateName(value)}) {
  return <span className={'pill '+String(value || '').toLowerCase()}>{label}</span>;
}
export function Header() {
  return <><header className="topbar"><div className="brand"><span className="mark" aria-hidden="true">FL</span>Plugin-Workflow</div></header>
    <nav className="sitenav" aria-label="全站导航"><a href="/">设备</a><a href="/sessions">工作流</a><a href="/vllm">vLLM-Plugin-FL</a><a href="/sglang">SGLang-Plugin-FL</a></nav></>;
}
export function Summary({items}) {
  return <div className="summary">{items.map(([id,label,value,mono])=><div key={id}><span className="label">{label}</span><span className={'value'+(mono?' mono':'')} id={id}>{safe(value)}</span></div>)}</div>;
}
export function EmptyRow({cols,children}) {
  return <tr><td colSpan={cols} className="empty">{children}</td></tr>;
}
export function evidenceCounts(tests) {
  const counts={executed:0,passed:0,failed:0,skipped:0};
  for(const test of tests) for(const key of Object.keys(counts)) counts[key]+=test.evidence?.[key] || 0;
  return counts.executed ? `执行 ${counts.executed} · 通过 ${counts.passed} · 失败 ${counts.failed} · 跳过 ${counts.skipped}` : '—';
}
export function projectUrl(path, fallback) {
  const url=new URL(path,location.href);
  const project=new URLSearchParams(location.search).get('project') || fallback;
  if(project) url.searchParams.set('project',project);
  return url.href;
}
export async function readLog(platform, attempt, fallback) {
  const params=new URLSearchParams({platform,attempt,tail:'120'});
  const response=await fetch(projectUrl('/api/logs?'+params,fallback),{cache:'no-store'});
  const result=await response.json();
  if(!response.ok) throw Error(result.error || `日志接口返回 ${response.status}`);
  return (result.logs || []).map(x=>`# ${x.label}\n${(x.lines || []).join('\n')}`).join('\n\n') || '尚无日志';
}
export function usePoll(endpoint, errorPrefix) {
  const [snapshot,setSnapshot]=useState({data:null,updated:''});
  const [notice,setNotice]=useState('');
  const refresh=useCallback(async()=>{
    try {
      const response=await fetch(projectUrl(endpoint),{cache:'no-store'});
      if(!response.ok) throw Error(`状态接口返回 ${response.status}`);
      setSnapshot({data:await response.json(),updated:new Date().toLocaleTimeString()});
      setNotice('');
    } catch(error){setNotice(errorPrefix+error.message);}
  },[endpoint,errorPrefix]);
  useEffect(()=>{refresh();const timer=setInterval(refresh,2000);return ()=>clearInterval(timer);},[refresh]);
  return {...snapshot,notice,setNotice,refresh};
}
