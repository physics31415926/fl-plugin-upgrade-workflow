import React, { useCallback, useEffect, useRef, useState } from 'react';

export function scoped(path, project) {
  return project ? `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}` : path;
}
export async function request(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${response.status}`);
  }
  return response.json();
}
export const post = (path, project, body) =>
  request(scoped(path, project), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
export const sessionPath = (id) => `/api/flagscale-sessions/${encodeURIComponent(id)}`;
export const conversationUrl = (project, session) => '/sessions?' + new URLSearchParams({ project, session });
export const readSettings = (project) =>
  request(scoped('/api/agent-settings?provider=flagscale', project)).then((data) => data.settings || data);

// Stop old poll responses from painting over a mutation or a newer project.
export function useResource(path, interval = 0) {
  const [data, setData] = useState(null),
    [error, setError] = useState('');
  const revision = useRef(0),
    loading = useRef(false);
  const reload = useCallback(async () => {
    if (!path) return;
    const id = ++revision.current;
    loading.current = true;
    try {
      const result = await request(path);
      if (id === revision.current) {
        setData(result);
        setError('');
      }
    } catch (e) {
      if (id === revision.current) setError(e.message);
    } finally {
      if (id === revision.current) loading.current = false;
    }
  }, [path]);
  useEffect(() => {
    reload();
    const timer =
      interval &&
      setInterval(() => {
        if (!document.hidden && !loading.current) reload();
      }, interval);
    return () => {
      clearInterval(timer);
      revision.current++;
      loading.current = false;
    };
  }, [reload, interval]);
  return { data, error, reload };
}
export function Notice({ id, error, children }) {
  return children ? (
    <div id={id} className={'notice' + (error ? ' error' : '')} role={error ? 'alert' : 'status'}>
      {children}
    </div>
  ) : null;
}
export function Dialog({ id, title, onClose, locked, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      id={id}
      className="fs-settings"
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!locked) onClose();
      }}
    >
      <div className="fs-head">
        <h2>{title}</h2>
        <button type="button" className="btn small" disabled={locked} onClick={onClose}>
          关闭
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function ModelPicker({ project, value, base, connection, onSelect, onClose }) {
  const [query, setQuery] = useState(''),
    [catalog, setCatalog] = useState([]),
    [status, setStatus] = useState(''),
    [pending, setPending] = useState(true),
    [version, setVersion] = useState(0),
    [defaultModel, setDefault] = useState(base);
  const list = useRef(null),
    search = useRef(null);
  useEffect(() => {
    let current = true;
    setPending(true);
    setCatalog([]);
    setStatus('正在探测可用模型…');
    (async () => {
      if (connection?.needsKey) throw new Error('请先为此服务填写 API Key');
      const data = await post('/api/flagscale/models', project, connection?.body || {});
      if (current) {
        setCatalog(data.models.map((m) => m.id));
        setDefault(data.default_model);
        setStatus(`已探测到 ${data.models.length} 个模型`);
      }
    })()
      .catch((e) => current && setStatus(e.message + '，也可手动输入模型 ID'))
      .finally(() => current && setPending(false));
    return () => {
      current = false;
    };
  }, [project, version, connection]);
  const q = query.trim();
  const options = catalog.filter((id) => id.toLowerCase().includes(q.toLowerCase())).map((id) => [id, id]);
  if (!q && !connection) options.unshift(['', '跟随默认模型' + (defaultModel ? ' · ' + defaultModel : '')]);
  if (/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(q) && !catalog.includes(q))
    options.push([q, '手动使用 ' + q]);
  return (
    <Dialog id="model-picker" title={connection ? '选择本机默认模型' : '选择会话模型'} onClose={onClose}>
      <div className="field">
        <input
          ref={search}
          type="search"
          id="model-search"
          autoFocus
          maxLength={200}
          aria-label="搜索或输入模型 ID"
          placeholder="搜索或输入模型 ID"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              list.current.querySelector('button')?.focus();
            }
            if (e.key === 'Enter' && q && !pending && options.length) onSelect(options[0][0]);
          }}
        />
      </div>
      <div className="fs-head">
        <span id="model-status" role="status">
          {status}
        </span>
        <button className="btn small" disabled={pending} onClick={() => setVersion((v) => v + 1)}>
          重新探测
        </button>
      </div>
      <div
        className="model-list"
        ref={list}
        aria-label="可用模型"
        onKeyDown={(e) => {
          if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault();
            (e.key === 'ArrowDown'
              ? e.target.nextElementSibling
              : e.target.previousElementSibling || search.current
            )?.focus();
          }
        }}
      >
        {options.map(([id, label]) => (
          <button
            type="button"
            className="model-option"
            key={id}
            aria-pressed={id === value}
            onClick={() => onSelect(id)}
          >
            {label}
          </button>
        ))}
        {!pending && !options.length && (
          <span>{q ? '请输入有效的模型 ID' : '可直接在搜索框输入模型 ID'}</span>
        )}
      </div>
    </Dialog>
  );
}
export function ModelButton({ value, base, ...props }) {
  return (
    <button type="button" className="btn small model-trigger" aria-haspopup="dialog" {...props}>
      {value || (base ? '默认 · ' + base : '跟随默认模型')}
    </button>
  );
}
export function Settings({ project, onClose, onSaved }) {
  const [saved, setSaved] = useState(null),
    [form, setForm] = useState({ llm_provider: 'anthropic', base_url: '', model: '', api_key: '' });
  const [feedback, setFeedback] = useState('正在读取本机配置…'),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false),
    [connection, setConnection] = useState(null);
  useEffect(() => {
    let live = true;
    readSettings(project)
      .then((s) => {
        if (live) {
          setSaved(s);
          setForm({
            llm_provider: s.llm_provider || 'anthropic',
            base_url: s.base_url || '',
            model: s.model || '',
            api_key: '',
          });
          setFeedback('');
        }
      })
      .catch((e) => {
        if (live) {
          setError(true);
          setFeedback(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [project]);
  const change = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const needsKey = !form.api_key.trim() && (!saved?.configured || form.base_url.trim() !== saved.base_url);
  async function verify() {
    if (!saved || busy) return;
    if (needsKey) {
      setError(true);
      setFeedback('请为该服务填写 API Key。');
      return;
    }
    const changes = Object.fromEntries(
      Object.entries(form)
        .map(([k, v]) => [k, v.trim()])
        .filter(([k, v]) => (k === 'api_key' ? !!v : v !== saved[k])),
    );
    change('api_key', '');
    setBusy(true);
    setError(false);
    setFeedback('正在通过 FlagScale 验证模型连接…');
    try {
      const data = await post('/api/flagscale/check', project, changes);
      delete changes.api_key;
      setSaved({ ...saved, ...changes, configured: true });
      onSaved(form.model);
      setFeedback(data.saved ? '连接成功，已保存到本机。' : '连接成功，当前配置可用。');
    } catch (e) {
      setError(true);
      setFeedback(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog id="fs-settings" title="FlagScale 模型连接" onClose={onClose} locked={busy}>
      <p className="fs-meta">
        本机项目共用此配置。验证时仅向下方服务发送一条简短测试消息，不包含项目内容，不执行工具。可能产生少量模型费用。
      </p>
      <div className="field">
        <label htmlFor="fs-provider">接口协议</label>
        <select
          id="fs-provider"
          value={form.llm_provider}
          disabled={!saved || busy}
          onChange={(e) => change('llm_provider', e.target.value)}
        >
          <option value="anthropic">Anthropic</option>
          <option value="openai">OpenAI</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="fs-url">服务地址</label>
        <input
          id="fs-url"
          type="url"
          value={form.base_url}
          disabled={!saved || busy}
          onChange={(e) => change('base_url', e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="fs-key">API Key</label>
        <input
          id="fs-key"
          type="password"
          autoComplete="new-password"
          maxLength={4096}
          spellCheck={false}
          placeholder={saved?.configured ? '留空使用已保存的密钥' : '填入此服务的 API Key'}
          value={form.api_key}
          disabled={!saved || busy}
          onChange={(e) => change('api_key', e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="fs-model">默认模型</label>
        <ModelButton
          id="fs-model"
          value={form.model}
          disabled={!saved || busy}
          onClick={() =>
            setConnection({
              needsKey,
              body: {
                llm_provider: form.llm_provider,
                base_url: form.base_url.trim(),
                ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
              },
            })
          }
        />
      </div>
      <Notice error={error}>{feedback}</Notice>
      <button className="btn primary" disabled={!saved || busy} onClick={verify}>
        验证并保存
      </button>{' '}
      <span className="hint">验证失败时保留原配置</span>
      {connection && (
        <ModelPicker
          project={project}
          connection={connection}
          value={form.model}
          onClose={() => setConnection(null)}
          onSelect={(v) => {
            change('model', v);
            setConnection(null);
          }}
        />
      )}
    </Dialog>
  );
}
