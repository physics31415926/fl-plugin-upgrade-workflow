import React, {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Topbar} from './topbar';
import {appUrl} from './project-model.mjs';

const kinds = {version_upgrade: '版本升级', backend_adapt: '后端适配', precision_check: '精度对齐'};
const executors = {harness: 'DeepSeek Harness', flagscale: 'FlagScale Agent', codex: 'Codex'};
const statuses = {
  idle:'空闲', pending:'待处理', queued:'排队中', starting:'启动中', accepted:'已接收', running:'运行中',
  disconnected:'已断开', paused:'已暂停', waiting_input:'等待输入', waiting_approval:'等待确认', interrupted:'已中断',
  failed:'失败', error:'错误', cancelled:'已取消', canceled:'已取消', completed:'已完成', done:'已完成',
  succeeded:'成功', success:'成功', stopped:'已停止', blocked:'受阻',
};
const label = (map, value) => Object.prototype.hasOwnProperty.call(map, value) ? map[value] : '未知';
const time = value => {
  const date = new Date(typeof value === 'string' ? value : NaN);
  return Number.isFinite(date.valueOf()) ? date.toLocaleString('zh-CN', {hour12:false}) : '—';
};
async function records(path, project, key, signal) {
  const res = await fetch(appUrl(path, project), {signal, cache:'no-store', credentials:'same-origin', redirect:'error'});
  if (!res.ok) throw Error();
  const data = await res.json();
  if (data.error || !Array.isArray(data[key])) throw Error();
  return data[key];
}

function Workflow() {
  const [projects, setProjects] = useState(null), [project, setProject] = useState('');
  const [result, setResult] = useState(null), [attempt, retry] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    records('api/projects', null, 'projects', ctl.signal).then(list => {
      if (ctl.signal.aborted) return;
      const requested = new URLSearchParams(location.search).get('project');
      setProjects(list);
      setProject(list.find(p => p.id === requested)?.id || list[0]?.id || '');
    }).catch(() => {if (!ctl.signal.aborted) setProjects(false);});
    return () => ctl.abort();
  }, []);
  useEffect(() => {
    if (!project) return;
    const ctl = new AbortController();
    records('api/public-workflows', project, 'runs', ctl.signal).then(rows => {
      if (!ctl.signal.aborted) setResult({project, rows});
    }).catch(() => {if (!ctl.signal.aborted) setResult({project, error:true});});
    return () => ctl.abort();
  }, [project, attempt]);
  const select = id => {
    const url = new URL(location.href);
    url.searchParams.set('project', id);
    history.replaceState(null, '', url);
    setResult(null); setProject(id);
  };
  const current = result?.project === project ? result : null;
  return <><Topbar page="workflow" project={project} publicWorkflow/><main>
    <h1>工作流运行记录</h1>
    <p>此页只读，展示所选项目已公开的工作流运行摘要，不是完整的 DSH 会话历史。日志、对话和任务控制仅在管理端提供。</p>
    {projects?.length > 0 && <label>项目<select value={project} onChange={e => select(e.target.value)}>{projects.map(p => <option key={p.id} value={p.id}>{p.label || p.id}</option>)}</select></label>}
    <section className="panel" aria-labelledby="list-title"><h2 id="list-title">运行列表</h2>
      <div role="status">{projects === false ? <>项目列表暂不可用。<button onClick={() => location.reload()}>重试</button></> : projects?.length === 0 ? '尚未配置项目。' : !current ? '正在读取运行记录…' : current.error ? <>运行记录暂不可用。<button onClick={() => {setResult(null); retry(n => n+1);}}>重试</button></> : current.rows.length ? `共 ${current.rows.length} 条公开记录` : '此项目暂无公开的工作流运行记录。'}</div>
      {!!current?.rows?.length && <table><thead><tr>{['工作流类型','执行器','后端','状态','开始时间'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
        <tbody>{current.rows.map((run,i) => <tr key={i}><td>{label(kinds,run.kind)}</td><td>{label(executors,run.executor)}</td><td>{run.backend || '—'}</td><td>{label(statuses,run.status)}</td><td>{time(run.started_at)}</td></tr>)}</tbody></table>}
    </section></main></>;
}
createRoot(document.getElementById('public-workflow-root')).render(<Workflow/>);
