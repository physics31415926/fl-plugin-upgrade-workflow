import React from 'react';

function Reason({f,value}) {
  const text=f.reasonText(value);
  return text ? <span className="sub status-reason" title={text}>{text}</span> : null;
}

function ReadingTime({ f, host, checked = false }) {
  const field = checked ? 'checked' : 'age';
  const label = React.useSyncExternalStore(f.times.subscribe, () => f.times.getSnapshot().get(host.id)?.[field]);
  return label ?? (checked ? f.checkedText(host) : f.ageText(host));
}

export function Host({f,host}) {
  const old=f.stale(host),kind=f.verdict(host),accel=host.accel||{},cards=accel.cards||[];
  const selected=f.state.selected===host.id;
  const count=old?'可用数待确认':f.finite(accel.total)&&accel.total>0?`${f.number(accel.free)} / ${f.number(accel.total)} 可用`:'未报告卡数';
  return <tr className={selected?'selected':''}>
    <td><button type="button" className="host-button" aria-expanded={selected} onClick={()=>{f.state.selected=selected?null:host.id;f.render();}}>{host.label||host.ssh_alias||'未命名设备'}</button>
      {host.ssh_alias&&host.ssh_alias!==host.label&&<span className="sub mono">{host.ssh_alias}</span>}{!!host.task_count&&<span className="sub">{f.number(host.task_count)} 个工作台任务</span>}</td>
    <td>{host.backend_label||f.labels[host.backend]||'无法识别'}<span className="sub">{accel.card_name||'型号待采集'}</span>{host.backend==='rocm'&&f.state.allowed&&<span className="sub">仅资源监控</span>}</td>
    <td><span className={'pill '+kind}>{f.statusNames[kind]}</span><Reason f={f} value={host.error}/></td>
    <td><div className="cards">{cards.length?cards.map(card=>{const status=f.cardState(card,old);return <span key={card.index} className={'card-chip '+status} title={['设备 '+card.index,f.cardStatusNames[status],f.reasonText(card.reason)].filter(Boolean).join(' · ')}>{f.cardSymbol(card,old)}</span>}):<span className="muted">—</span>}</div><span className="sub">{count}{accel.chips_per_card>1&&` · ${f.number(accel.physical_cards)} 板 × ${f.number(accel.chips_per_card)} 芯片`}</span></td>
    <td className="mono">{f.memoryText(host)}</td><td>{f.percent(host.node?.cpu_pct)} / {f.percent(host.node?.mem_pct)}<span className="sub">每核负载 {f.number(host.node?.load_per_cpu,2)}</span></td>
    <td>读数 <ReadingTime f={f} host={host}/><span className="sub" title={'最近检查：'+f.checkedText(host,true)}>检查 <ReadingTime f={f} host={host} checked/></span>{old&&<span className="sub">历史读数 · 不计入可用资源</span>}</td>
  </tr>;
}

function DetailTable({columns,id,children}) {
  return <div className="table-wrap"><table className="detail-table"><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody id={id}>{children}</tbody></table></div>;
}

export function Detail({f}) {
  const host=f.currentHosts().find(item=>item.id===f.state.selected),old=!!host&&f.stale(host),cards=host?.accel?.cards||[];
  const processes=new Map();
  for(const card of cards)for(const p of card.procs||[]){const shared=card.procs_shared===true,key=`${shared?'host':card.index}:${p.pid}:${p.name}`;if(!processes.has(key))processes.set(key,{key,p,shared,index:card.index});}
  const rows=[...processes.values()];
  return <section id="device-detail" className="panel detail" aria-labelledby="detail-title" hidden={!host}>
    <header className="detail-head"><div><h2 id="detail-title">{host&&(host.label||host.ssh_alias||'设备详情')}</h2><p id="detail-summary" className="muted">{host&&[host.backend_label||f.labels[host.backend]||'无法识别',host.accel?.card_name,f.statusNames[f.verdict(host)]].filter(Boolean).join(' · ')}{host&&<> · 读数 <ReadingTime f={f} host={host}/></>}</p></div><button id="close-detail" className="button" type="button" onClick={()=>{f.state.selected=null;f.render()}}>收起详情</button></header>
    <p id="detail-note" className="detail-note">{host&&['最近检查：'+f.checkedText(host,true),old?'以下为上次读数，当前可用性待重新确认。':'',host.error].filter(Boolean).join('\n')}</p>
    <DetailTable id="card-details" columns={['设备编号','状态','利用率','显存','温度','功耗']}>{cards.map(card=>{const kind=f.cardState(card,old);return <tr key={card.index}><td className="mono">{card.index}{card.card!=null&&`（板 ${card.card}）`}</td><td><span className={'pill '+kind}>{f.cardStatusNames[kind]}</span><Reason f={f} value={card.reason}/></td><td>{f.percent(card.util)}</td><td>{f.memory(card.mem_used)} / {f.memory(card.mem_total)}</td><td>{f.finite(card.temp)?f.number(card.temp,1)+' °C':'—'}</td><td>{f.finite(card.power)?f.number(card.power,1)+' W':'—'}</td></tr>})}</DetailTable>
    <DetailTable id="process-details" columns={['范围','PID','进程','用户','显存']}>{rows.map(({p,shared,index,key})=><tr key={key}><td>{shared?'整机进程':'设备 '+index}</td><td className="mono">{p.pid??'—'}</td><td>{p.name||'—'}</td><td>{p.user||'—'}</td><td>{f.memory(p.mem_mib)}</td></tr>)}</DetailTable>
    <p id="process-note" className="detail-note">{rows.length?'只显示资源工具返回的进程名，不读取完整命令行。':'未列出进程；可用性综合显存、利用率及采集完整性判断。'}{rows.some(p=>p.shared)&&' 整机进程无法确认归属到哪张卡。'}</p>
  </section>;
}
