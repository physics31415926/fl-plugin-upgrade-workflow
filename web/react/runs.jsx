import { Topbar } from './topbar';
import React,{useEffect,useRef,useState} from 'react';
import {RefreshTime} from './polling';
import {createRoot} from 'react-dom/client';
import {EmptyRow,Pill,Summary,evidenceCounts,readLog,safe,stateName,usePoll} from './workflow-common.jsx';
import {stepChips} from './runs-steps.js';
import {stepCaption} from './sessions-status.jsx';
import {CheckpointButtons} from './sessions-runs.jsx';

const phases={idle:'未启动',preflight:'预检',cuda_adapt:'CUDA 适配',cuda_test:'CUDA 验收',backend_adapt_test:'Backend 并行',complete:'收尾',integration:'汇合验收'};
const runName=value=>({error:'读取失败',unknown:'未知'})[String(value || '').toLowerCase()] || stateName(value);
const phaseName=value=>phases[value] || safe(value);
const phaseFor=run=>stepCaption(run) || phaseName(run.phase);
const available=run=>Boolean(run.configured || run.executor);
const keyFor=run=>JSON.stringify([run.project_id,run.executor,run.run_id]);
const target=run=>run.target_vllm_ref || run.config?.target_vllm_ref;
const base=run=>run.plugin_base_sha || run.config?.base_sha;
const RunPill=({value})=><Pill value={value} label={runName(value)}/>;
const Head=({columns})=><thead><tr>{columns.map(s=><th key={s}>{s}</th>)}</tr></thead>;

function RunRow({run,onSelect,checkpointProps}) {
  const configured=available(run),lanes=Object.values(run.platforms || {});
  return <tr><td><strong>{run.label || run.project_id}</strong><span className="subtle" style={{display:'block'}}>{run.project_id?'项目 '+run.project_id:''}</span></td>
    <td><RunPill value={configured?run.status || 'idle':'unknown'}/></td><td>{configured?phaseFor(run):safe(run.error)}</td>
    {[target(run),base(run),run.run_id].map((value,i)=><td key={i} className="mono">{configured?safe(value):'—'}</td>)}
    <td>{run.executor==='harness' ? <CheckpointButtons run={run} {...checkpointProps}/> : <div className="step-strip">{run.executor ? (run.steps || []).join(' → ') : configured&&run.platforms&&stepChips(run).map(([label,st])=><span key={label} className={'step-chip '+st}>{label}</span>)}</div>}</td>
    <td className="mono">{configured&&lanes.length?lanes.map(x=>x.kind==='cuda'?'cuda*':x.name).filter(Boolean).join(', ')||'—':'—'}</td>
    <td>{configured?<button type="button" className="text-button" onClick={()=>onSelect(run)}>详情</button>:'—'}</td></tr>;
}
function PlatformRow({name,lane,onLog}) {
  const attempt=lane.attempts?.at(-1) || {},adapt=attempt.commands?.find(x=>x.label==='adapt');
  return <tr><td>{name+(lane.kind==='cuda'?'（基线）':'')}</td><td><RunPill value={adapt?.status || lane.status || 'pending'}/> / <RunPill value={lane.status || 'pending'}/></td>
    <td className="mono">{attempt.number?`第 ${attempt.number} 次`:'—'}</td><td className="mono">{evidenceCounts(Object.values(attempt.tests || {}))}</td><td className="subtle">{attempt.error || lane.error || '—'}</td>
    <td>{attempt.number?<button type="button" className="text-button" onClick={()=>onLog(name,attempt.number)}>查看</button>:'—'}</td></tr>;
}
function RunDetail({selected,log,onLog}) {
  const section=useRef(null),run=selected;
  useEffect(()=>{if(run)section.current?.scrollIntoView?.({behavior:'smooth',block:'nearest'});},[run && keyFor(run)]);
  const fields=run?[['项目',run.label || run.project_id],['运行编号',run.run_id],['运行状态',runName(run.status)],['当前阶段',phaseFor(run)],['目标 vLLM / 上游',target(run)],['插件基线',base(run)],['开始时间',run.started_at],['结束时间',run.finished_at]]:[];
  const lanes=Object.entries(run?.platforms || {});
  return <section aria-labelledby="detail-heading" id="detail-section" ref={section} hidden={!run}><h2 id="detail-heading">运行详情</h2><p className="subtle" id="detail-error">{run?.error?String(run.error):''}</p>
    <div className="detail-grid" id="detail-meta">{fields.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{safe(value)}</dd></div>)}</div>
    <div className="table-wrap" style={{marginTop:14}}><table><Head columns={['平台','阶段状态','尝试次数','证据计数','错误','日志']}/><tbody id="detail-platforms">{lanes.length?lanes.map(([name,lane])=><PlatformRow key={name} name={name} lane={lane} onLog={(platform,attempt)=>onLog(run,platform,attempt)}/>):run?<EmptyRow cols={6}>该运行尚未配置平台</EmptyRow>:null}</tbody></table></div>
    <pre id="detail-log" className="mono" hidden={log===null} style={{marginTop:12,maxHeight:300,overflow:'auto',whiteSpace:'pre-wrap',background:'light-dark(#f4f6f9,#121a26)',padding:12,borderRadius:8}}>{log}</pre></section>;
}
function Runs() {
  const {data,updated,notice,setNotice,refresh}=usePoll('/api/workflow-runs','无法读取运行看板数据：');
  const [checkpoint,setCheckpoint]=useState(null);
  const [selected,setSelected]=useState(null),[log,setLog]=useState(null);
  const runs=data?.runs || [],configured=runs.filter(available);
  const count=(...states)=>data?configured.filter(r=>states.includes(r.status)).length:null;
  async function loadLog(run,platform,attempt){try{setLog(await readLog(platform,attempt,run.project_id));}catch(error){setNotice('无法读取日志：'+error.message);}}
  return <div className="shell"><Topbar page="workflow" /><main><header><div><h1>Workflow 运行看板</h1><p className="subtle">按项目分组 · 运行状态 · 当前阶段 · 步骤时间线 · 关联设备与日志</p></div></header>
    <div id="notice" className="notice" role="alert" hidden={!notice}>{notice}</div>
    <Summary items={[["count-projects","项目数",data?runs.length:null],['count-running','运行中',count('running','pausing','preparing','queued')],['count-passed','已通过',count('passed')],['count-failed','失败 / 待处理',count('failed','blocked','error')],['count-integration','待汇合验收',count('ready_for_integration')]]}/>
    <section aria-labelledby="runs-heading"><h2 id="runs-heading">各项目运行状态</h2><div className="table-wrap"><table><Head columns={['项目','运行状态','当前阶段','目标版本','插件基线','运行编号','步骤概览','设备 / 后端','操作']}/><tbody id="runs">{runs.length?runs.map(run=><RunRow key={keyFor(run)} run={run} checkpointProps={{selected:checkpoint?.run===keyFor(run)?checkpoint:null,onSelect:setCheckpoint,enabled:data?.checkpoint_review_enabled===true,previewEnabled:data?.checkpoint_preview_enabled===true,reload:refresh}} onSelect={r=>{setSelected(keyFor(r));setLog(null);}}/>):<EmptyRow cols={9}>{data?'没有已配置的项目':'连接中'}</EmptyRow>}</tbody></table></div></section>
    <RunDetail selected={runs.find(r=>keyFor(r)===selected)} log={log} onLog={loadLog}/>
    <footer id="updated">{runs.length?<><RefreshTime store={updated} prefix="最近刷新："/> · 页面每 2 秒刷新状态。</>:'页面每 2 秒刷新状态。运行级控制（启动 / 暂停 / 重试 / 取消）仍位于“升级工作流”页面。'}</footer></main></div>;
}
createRoot(document.getElementById('root')).render(<Runs/>);
