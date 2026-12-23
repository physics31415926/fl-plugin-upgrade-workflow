import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

const endpoint = '/api/access-shares';
async function request(path, body) {
  const options = { credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' };
  if (body !== undefined) Object.assign(options, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const response = await fetch(path, options);
  let data;
  try { data = await response.json(); }
  catch { throw new Error('服务暂时不可用，请稍后重试'); }
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : '操作未完成，请刷新后重试');
  return data;
}

function validShareUrl(value, publicUrl) {
  try {
    const url = new URL(value), base = new URL(publicUrl);
    return url.protocol === 'https:' && url.origin === base.origin && !url.username && !url.password && !url.search &&
      url.pathname === base.pathname.replace(/\/$/, '') + '/access' && /^#token=[A-Za-z0-9_-]{43}$/.test(url.hash);
  } catch { return false; }
}

function timeText(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {hour12:false}) : '时间未知';
}

function FreshShare({fresh, dismiss, notify}) {
  const input = useRef(null);
  async function copy() {
    try { await navigator.clipboard.writeText(fresh.url); notify('链接已复制。'); }
    catch {
      if (!input.current) return;
      input.current.focus(); input.current.select();
      notify('浏览器未允许复制，已选中链接，请手动复制。');
    }
  }
  return <div id="fresh-share" className="result">
    <strong>链接已创建</strong><p className="muted" id="fresh-expires">{fresh.share.permanent === true ? '永久有效，可随时在下方撤销权限' : '有效至 ' + timeText(fresh.share.expires_at)}</p>
    <div className="copy-row">
      <input ref={input} id="share-url" value={fresh.url} readOnly aria-label="新建的管理分享链接" autoComplete="off" spellCheck={false}/>
      <button id="copy-share" className="button primary" type="button" onClick={copy}>复制链接</button>
    </div>
    <div className="result-actions"><span className="muted">链接只在创建后显示一次，请在关闭前复制。</span><button className="text-button" id="dismiss-share" type="button" onClick={dismiss}>隐藏链接</button></div>
  </div>;
}

function ShareList({shares, busy, revoke, refresh}) {
  return <section className="panel" aria-labelledby="list-title">
    <div className="section-title"><h2 id="list-title">已创建的链接</h2><button id="refresh-shares" className="button" type="button" onClick={refresh} disabled={busy}>刷新列表</button></div>
    <p className="description">撤销后，该链接和已经打开的管理会话都会失效；正在执行的任务会继续运行。</p>
    <div className="table-wrap"><table><thead><tr>{['备注','状态','到期时间','操作'].map(title => <th key={title} scope="col">{title}</th>)}</tr></thead>
      <tbody id="share-list">{shares?.map(share => {
        const label = share.label || '未填写备注';
        return <tr key={share.id}>
          <td>{label}</td><td><span className={'status' + (share.active ? '' : ' inactive')}>{share.revoked_at ? '已撤销' : share.active ? '有效' : '已到期'}</span></td>
          <td>{share.permanent === true ? '永久有效（可撤销）' : <time dateTime={share.expires_at}>{timeText(share.expires_at)}</time>}</td>
          <td>{share.active ? <button type="button" className="button danger" aria-label={`撤销 ${label} 的管理权限`} disabled={busy} onClick={() => revoke(share.id)}>撤销权限</button> : '—'}</td>
        </tr>;
      })}</tbody>
    </table></div>
    {!shares?.length && <p className="empty" id="empty-shares">{shares ? '暂无分享链接' : '正在读取分享记录…'}</p>}
  </section>;
}

function ShareManager() {
  const [config, setConfig] = useState({available:false, publicUrl:'', shares:null});
  const [busy, setBusy] = useState(false), lock = useRef(false);
  const [notice, setNotice] = useState({text:'', error:false});
  const [fresh, setFresh] = useState(null);
  function notify(text, error=false) { setNotice({text, error}); }
  async function run(action) {
    if (lock.current) return;
    lock.current = true; setBusy(true); notify('');
    try { await action(); } catch (error) { notify(error.message, true); }
    finally { lock.current = false; setBusy(false); }
  }
  async function loadShares() {
    const data = await request(endpoint);
    const available = data.available === true;
    setConfig({available, publicUrl:data.public_url || '', shares:Array.isArray(data.shares) ? data.shares : []});
    if (!available) notify('尚未启用局域网管理分享，请先完成 HTTPS 分享服务配置。');
  }
  function refresh() {
    return run(async () => {
      try { await loadShares(); }
      catch (error) { setConfig(prev => ({...prev, available:false})); throw error; }
    });
  }
  useEffect(() => { refresh(); }, []);
  function create(event) {
    event.preventDefault();
    if (!config.available) return;
    const form = event.currentTarget;
    return run(async () => {
      setFresh(null);
      const duration = form.elements.duration.value;
      const lifetime = duration === 'permanent' ? {permanent:true} : {expires_in_hours:Number(duration)};
      const data = await request(endpoint, {label:form.elements.label.value.trim(), ...lifetime});
      if (!validShareUrl(data.url, config.publicUrl)) throw new Error('分享链接无效，请刷新列表后重试');
      setFresh({url:data.url, share:data.share}); form.elements.label.value = '';
      notify('链接已创建，请复制给需要管理权限的人。');
      try { await loadShares(); } catch { notify('链接已创建，列表暂未更新；请先复制链接，再刷新列表。'); }
    });
  }
  function revoke(id) {
    return run(async () => {
      await request(`${endpoint}/${encodeURIComponent(id)}/revoke`, {});
      setFresh(prev => prev?.share.id === id ? null : prev);
      notify('权限已撤销，已打开的管理会话也会失效。'); await loadShares();
    });
  }
  const disabled = busy || !config.available;
  return <div className="shell">
    <header className="topbar"><div className="brand"><span className="mark" aria-hidden="true">FL</span>Plugin-Workflow</div></header>
    <nav className="sitenav" aria-label="全站导航"><a href="/">设备</a><a href="/sessions">工作流</a><a href="/vllm">vLLM-Plugin-FL</a><a href="/sglang">SGLang-Plugin-FL</a></nav>
    <main><h1>分享工作台权限</h1>
      <p className="intro">普通局域网链接仍然无需密码、仅可查看。通过专用链接进入的人可以管理任务、选择设备和修改 Agent 配置，并使用本机已配置的 SSH 与模型接口。</p>
      <div id="notice" className={'notice' + (notice.error ? ' error' : '')} role="status" aria-live="polite">{notice.text}</div>
      <section className="panel" aria-labelledby="create-title"><h2 id="create-title">创建管理链接</h2>
        <p className="description">链接本身就是访问凭证，请只发给需要管理权限的人。保存的 API Key 不会回显；链接到期或撤销后，访问者会恢复为只读权限。</p>
        <form id="share-form" className="form-grid" onSubmit={create}>
          <div><label htmlFor="share-label">备注 <span className="muted">（可选）</span></label><input id="share-label" name="label" maxLength={80} placeholder="例如：联调同事" autoComplete="off" disabled={disabled}/></div>
          <div><label htmlFor="share-duration">有效期</label><select id="share-duration" name="duration" defaultValue="24" disabled={disabled}><option value="1">1 小时</option><option value="24">24 小时</option><option value="168">7 天</option><option value="permanent">永久有效（可撤销）</option></select></div>
          <button id="create-share" className="button primary" type="submit" disabled={disabled}>{busy ? '正在处理…' : '创建分享链接'}</button>
        </form>
        {fresh && <FreshShare fresh={fresh} dismiss={() => setFresh(null)} notify={notify}/>}
      </section>
      <ShareList shares={config.shares} busy={busy} refresh={refresh} revoke={revoke}/>
      <p className="footnote">分享链接的创建与撤销仅由本机维护者管理。权限覆盖此工作台中的所有监控项目。</p>
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<ShareManager />);
