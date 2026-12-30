import { Topbar } from './topbar';
import React,{useState,useEffect,useLayoutEffect,useReducer,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {createOverview} from './overview-model';
import {ProjectCard} from './overview-card';
import {exportAvailable} from './overview-data';
import {usePolling} from './polling';
import {alignProjects} from './overview-align';

async function loadHomeDevices(path) {
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const data = await response.json();
  // Time since the last reading and per-card metrics aren't shown in this grid.
  return (data.devices || data.profiles || data.hosts || []).map(
    ({ id, label, ssh_alias, backend, role, host, available }) =>
      ({ id, label, ssh_alias, backend, role, host, available }),
  );
}

const HomeDevices = React.memo(function HomeDevices() {
  const { data: devices, reload: load } = usePolling('api/devices', 30000, loadHomeDevices);
  return <section id="device-hero" style={{marginBottom:24}}><div style={{display:'flex',justifyContent:'space-between',alignItems:'center',flexWrap:'wrap',gap:10,marginBottom:14}}><div><h2 style={{margin:0,fontSize:18,fontWeight:700}}>设备状态</h2><p style={{margin:'4px 0 0',fontSize:13,color:'var(--muted)'}}>当前可用的验证设备；点击“刷新设备”同步最新信息。</p></div><div style={{display:'flex',gap:8,alignItems:'center'}}><button id="home-refresh-devices" className="button" type="button" onClick={load}>刷新设备</button><a href="/devices" style={{fontSize:13,color:'var(--blue)'}}>完整设备页 →</a></div></div>
    <div id="home-device-grid" style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(260px,1fr))',gap:12}}>{devices&&(devices.length?devices.map((d,i)=><div key={d.id||i} style={{background:'white',border:'1px solid var(--line)',borderRadius:10,padding:'14px 16px',boxShadow:'0 2px 10px rgba(25,45,76,.07)'}}><div style={{fontSize:13,fontWeight:650,marginBottom:5,overflowWrap:'anywhere'}}>{d.label||d.ssh_alias||d.id||'未知'}</div><div style={{display:'flex',flexWrap:'wrap',gap:5,marginBottom:8}}>{[d.backend,d.role,d.host].filter(Boolean).map((t,k)=><span key={k} style={{fontSize:11,color:'var(--muted)'}}>{t}</span>)}</div><span style={{fontSize:11,padding:'2px 8px',borderRadius:99,border:'1px solid var(--line)',color:d.available===false?'#b42318':d.available===true?'#1f7a33':'var(--muted)'}}>{d.available===false?'不可用':d.available===true?'可用':'未知'}</span></div>):<div style={{border:'1px dashed #e1e8f0',borderRadius:10,padding:'28px 24px',textAlign:'center',color:'var(--muted)',gridColumn:'1/-1'}}><strong style={{display:'block',color:'var(--ink)',fontSize:14,marginBottom:4}}>暂无设备记录</strong>前往设备页同步 SSH 配置或刷新采集。</div>)}</div></section>;
});
function Overview(){
  const [,render]=useReducer(n=>n+1,0),[m]=useState(()=>createOverview(render)),container=useRef(null);
  const rows=[...m.cards.values()],s=m.state,available=rows.some(exportAvailable),ready=typeof globalThis.FLOverviewExport?.download==='function';
  useEffect(()=>{let disposed=false,timer;const poll=()=>{if(!document.hidden)m.update();};m.initialize().then(()=>{if(!disposed&&m.cards.size){timer=setInterval(poll,15000);document.addEventListener('visibilitychange',poll);}});return ()=>{disposed=true;clearInterval(timer);document.removeEventListener('visibilitychange',poll);m.dispose();};},[m]);
  useLayoutEffect(() => {
    const node = container.current;
    let frame, active = true;
    const align = () => {
      if (!active || node.closest('[hidden]')) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => alignProjects(node));
    };
    // Observe content, not styles applied by alignProjects itself.
    const observer = new MutationObserver(align);
    observer.observe(node, { childList: true, subtree: true, characterData: true });
    observer.observe(node.closest('#home-legacy'), { attributes: true, attributeFilter: ['hidden'] });
    align();
    window.addEventListener('resize', align);
    document.fonts?.ready.then(align);
    return () => {
      active = false;
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', align);
    };
  }, []);
  return <div className="shell"><Topbar publicWorkflow={s.caps.public_workflow === true} />
  <main><HomeDevices/><hr style={{border:'none',borderTop:'1px solid var(--line,#e1e8f0)',margin:'0 0 24px'}}/><div id="home-legacy" hidden><div className="intro"><div><h1>多项目适配进展</h1><p>vLLM-Plugin-FL 与 SGLang-Plugin-FL</p></div><div className="overview-actions"><div className="intro-note">选择分支，查看适配进展与验收明细。</div><button id="export-overview" className="button" type="button" disabled={!ready||!available} title={!ready?'导出组件加载失败，请刷新页面重试':!available?'当前所选分支尚无可导出的结果':'导出当前所选分支的适配结果，支持离线查看'} onClick={m.download}>导出 HTML</button><p id="export-feedback" className="export-feedback" role="status" aria-live="polite">{s.feedback}</p></div></div>
    <div id="error" className="error" role="alert" hidden={!s.error}>{s.error}</div><div id="projects" className="projects" aria-label="仓库适配进展" ref={container}>{rows.length?rows.map(c=><ProjectCard key={c.project.id} card={c} model={m}/>):!s.error&&<div className="empty">正在读取两个仓库的分支、PR 和验收状态…</div>}</div>
    <p className="footnote" id="footnote">{s.readOnly?'团队只读看板每 15 秒读取状态，后台定期重新采集。可分别刷新各个仓库；原生子任务状态只读展示；机器配置、任务控制与原始私有存档由维护者在本机管理。':'每 15 秒读取监控状态。各仓库可独立选择分支和读取最新远端状态；验收范围与测试版本以 PR 描述或本地记录为准。'}</p></div></main><div hidden aria-hidden="true"><a id="access-shares-link" hidden={s.caps.access_shares!==true}></a><a id="devices-link" hidden={s.caps.devices!==true}></a><span id="access-mode" hidden={!s.readOnly&&!s.caps.shared_access}>{s.caps.shared_access?'分享管理权限':''}</span><span id="sync">{s.sync}</span></div></div>;
}
createRoot(document.getElementById('overview-root')).render(<Overview/>);
