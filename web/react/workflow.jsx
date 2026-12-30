import { Topbar } from './topbar';
import React, {useEffect, useRef, useState} from 'react';
import {RefreshTime} from './polling';
import {createRoot} from 'react-dom/client';
import {EmptyRow, Pill, Summary, evidenceCounts, projectUrl, readLog, safe, stateName, usePoll} from './workflow-common.jsx';
import {flowStates} from './workflow-flow.js';

function Lanes({data,onLog}) {
  const source=data?.platforms || data?.backends || {};
  const lanes=Array.isArray(source)?source.map(lane=>[lane.name || lane.platform || '—',lane]):Object.entries(source);
  return lanes.length ? lanes.map(([name,lane])=>{
    const attempt=lane.attempts?.at(-1) || {}, adapt=attempt.commands?.find(x=>x.label==='adapt') || lane.adapt || lane;
    const tests=Object.values(attempt.tests || {});
    const testStatus=tests.length && tests.every(x=>x.status==='passed') && lane.status==='passed'?'passed':tests.some(x=>x.status==='failed')?'failed':tests.some(x=>x.status==='running')?'running':'pending';
    return <tr key={name}><td>{name}</td><td><Pill value={typeof adapt==='string'?adapt:adapt.status || adapt.state || 'pending'} /></td><td><Pill value={testStatus}/></td><td className="mono">{evidenceCounts(tests)}</td><td className="subtle">{attempt.error || lane.error || '—'}</td><td>{attempt.number?<button type="button" className="text-button" onClick={()=>onLog(name,attempt.number)}>查看</button>:'—'}</td></tr>;
  }) : <EmptyRow cols={6}>{data?'尚未配置平台':'等待状态数据'}</EmptyRow>;
}

function Workflow() {
  const {data,updated,refresh,notice,setNotice}=usePoll('/api/status','无法读取工作流状态：');
  const [busy,setBusy]=useState(false), [log,setLog]=useState(null);
  const logRef=useRef(null);
  useEffect(()=>{if(log) logRef.current?.scrollIntoView?.({behavior:'smooth',block:'nearest'});},[log]);
  async function loadLog(name,attempt) {
    try{setLog({text:await readLog(name,attempt),details:`${name} · 第 ${attempt} 次尝试`,snapshot:data});}catch(error){setNotice('无法读取日志：'+error.message);}
  }
  async function act(name) {
    setBusy(true);
    try {
      const response=await fetch(projectUrl('/api/'+name),{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw Error(result.error || result.message || `操作失败 (${response.status})`);
      setNotice('');await refresh();
    }catch(error){setNotice(error.message);}finally{setBusy(false);}
  }
  const status=data?.status || data?.state || 'idle',active=['running','pausing','paused'].includes(status),lanes=Object.values(data?.platforms || {});
  const controls=[['start','启动',active],['pause','暂停后续阶段',status!=='running'],['resume','继续',status!=='paused'],['retry','重试失败项',status!=='failed'||!lanes.some(x=>x.kind==='cuda'&&x.status==='passed')||!lanes.some(x=>x.kind!=='cuda'&&x.status==='failed')],['cancel','取消',!active]];
  return <div className="shell"><Topbar page="workflow" /><main><header><div><h1>vllm-plugin-FL 升级工作流</h1><p className="subtle">版本固定 · CUDA 基线 · 多 backend 并行 · 严格验收</p></div>
    <div className="controls" aria-label="运行控制">{controls.map(([id,label,disabled])=><button key={id} id={id} className={id==='start'?'primary':undefined} type="button" disabled={busy || (!!data && disabled)} onClick={()=>act(id)}>{label}</button>)}</div></header>
    <div id="notice" className="notice" role="alert" hidden={!notice}>{notice}</div>
    <Summary items={[["status","运行状态",data?stateName(status):'连接中'],['target','目标 vLLM',data?.target_vllm_ref || data?.target || data?.config?.target_vllm_ref,true],['base','插件基线',data?.base_sha || data?.plugin_base_sha || data?.config?.base_sha,true],['run-id','运行编号',data?.run_id || data?.id,true]]}/>
    <section aria-labelledby="flow-heading"><h2 id="flow-heading">执行阶段</h2><div id="flow" className="flow">{data&&flowStates(data).map(([label,st])=><div className={'step '+st} key={label}><span className="name">{label}</span><span className="state">{stateName(st)}</span></div>)}</div></section>
    <section aria-labelledby="lanes-heading"><h2 id="lanes-heading">Backend 适配与验收</h2><div className="table-wrap"><table><thead><tr>{['平台','适配','验收','实际测试','问题','日志'].map(s=><th key={s}>{s}</th>)}</tr></thead><tbody id="lanes"><Lanes data={data} onLog={loadLog}/></tbody></table></div></section>
    <section aria-labelledby="details-heading"><h2 id="details-heading">当前详情</h2><p id="details" className="subtle">{log && log.snapshot===data?log.details:data?safe(data.error || data.message || data.detail || '当前没有需要处理的问题。'):'启动后显示命令结果与阻塞原因。'}</p><pre id="log" className="log" ref={logRef} hidden={!log}>{log?.text}</pre></section>
    <footer id="updated">{data?<><RefreshTime store={updated} prefix="最近刷新："/> · 页面每 2 秒刷新状态；暂停只阻止下一阶段开始。</>:'页面每 2 秒刷新状态；“暂停”只阻止下一阶段开始，已运行的命令会继续执行。'}</footer></main></div>;
}
createRoot(document.getElementById('root')).render(<Workflow/>);
