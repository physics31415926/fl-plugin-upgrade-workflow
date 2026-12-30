import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Dialog,
  ModelButton,
  ModelPicker,
  Notice,
  conversationUrl,
  post,
  request,
  scoped,
  sessionPath,
  useResource,
} from './sessions-common';
import { useSnapshot } from './polling';
import { createStore, shareJson } from './snapshot';
import { Pill } from './sessions-status';

const messages = {
  archive: '已归档，可在「FlagScale 会话 → 已归档」中恢复。',
  restore: '已恢复会话，未启动任务。',
  rename: '已更新会话名称。',
  delete: '会话已删除。',
  model: '已更新此会话的模型，下一轮生效。',
};
const retryText =
  '重试上一轮未完成的请求。遵守原任务范围和设备限制，先核对已有进度，不重复执行已完成的操作。';
function SessionControls({ row, busy, action, chat }) {
  const [renaming, setRenaming] = useState(false),
    [title, setTitle] = useState('');
  const archived = !!row?.archived;
  return (
    <>
      {!archived && (
        <button
          className="btn small"
          disabled={busy || !row}
          onClick={() => {
            setTitle(row.title || '');
            setRenaming(true);
          }}
        >
          重命名
        </button>
      )}
      <button
        className="btn small"
        disabled={busy || (!archived && !row?.can_archive)}
        onClick={() => action(archived ? 'restore' : 'archive')}
      >
        {archived ? (chat ? '恢复会话' : '恢复') : '归档'}
      </button>
      <button
        className="btn small danger"
        disabled={busy || !row?.can_delete}
        onClick={() => {
          if (window.confirm('确定删除该会话？删除后将不再出现在列表中。')) action('delete');
        }}
      >
        删除
      </button>
      {renaming && (
        <Dialog id="fs-rename-dialog" title="重命名会话" onClose={() => setRenaming(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!title.trim()) return;
              setRenaming(false);
              action('rename', { title: title.trim() });
            }}
          >
            <div className="field">
              <label htmlFor="fs-name">会话名称</label>
              <input
                autoFocus
                id="fs-name"
                required
                maxLength={80}
                autoComplete="off"
                value={title}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <button className="btn primary">保存</button>{' '}
            <button type="button" className="btn" onClick={() => setRenaming(false)}>
              取消
            </button>
          </form>
        </Dialog>
      )}
    </>
  );
}
export function SessionIndex({ active = true }) {
  const { data, error, reload } = useResource(active ? '/api/flagscale-sessions' : null, active ? 3000 : 0);
  const [archived, setArchived] = useState(false),
    [query, setQuery] = useState(''),
    [feedback, setFeedback] = useState(''),
    [failed, setFailed] = useState(false),
    [busy, setBusy] = useState(false);
  const rows = data?.sessions || [],
    count = rows.filter((r) => r.archived).length;
  async function act(row, op, body = {}) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setFeedback('正在保存…');
    try {
      await post(`${sessionPath(row.id)}/${op}`, row.project_id, body);
      await reload();
      setFeedback(messages[op]);
    } catch (e) {
      setFailed(true);
      setFeedback(e.message);
    } finally {
      setBusy(false);
    }
  }
  const filtered = rows.filter(
    (r) =>
      !!r.archived === archived &&
      [r.title, r.label, r.project_id, r.branch, r.id, r.model]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className="fs-head">
        <div className="fs-controls">
          {[
            ['未归档', false, rows.length - count],
            ['已归档', true, count],
          ].map(([text, flag, n]) => (
            <button
              key={text}
              className="btn small"
              aria-pressed={archived === flag}
              onClick={() => setArchived(flag)}
            >
              {text} · {n}
            </button>
          ))}
        </div>
        <input
          type="search"
          id="fs-search"
          placeholder="搜索名称、项目、分支或会话编号"
          aria-label="搜索 FlagScale 会话"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <Notice error={error || failed}>{error || feedback}</Notice>
      <div className="fs-index" id="fs-list">
        {filtered.map((row) => (
          <article key={`${row.project_id}/${row.id}`} className="fs-head fs-row">
            <a className="fs-entry" href={conversationUrl(row.project_id, row.id)}>
              {row.title || row.label + ' · ' + row.branch}
              <small>
                {[
                  row.title && row.label,
                  row.title && row.branch,
                  row.session_model || row.model,
                  '#' + row.id.slice(0, 8),
                  new Date(row.archived_at || row.updated_at).toLocaleString('zh-CN', { hour12: false }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </a>
            <div className="fs-controls">
              <Pill status={row.status} />
              <SessionControls row={row} busy={busy} action={(op, body) => act(row, op, body)} />
            </div>
          </article>
        ))}
        {!filtered.length && (
          <p className="empty">
            {!data && !error
              ? '正在加载…'
              : query
                ? '没有匹配的会话'
                : archived
                  ? '暂无已归档会话'
                  : '暂无未归档会话'}
          </p>
        )}
      </div>
    </>
  );
}
const PHASES = {
  starting: '正在启动 FlagScale…',
  thinking: '模型正在思考',
  answering: '模型正在整理回答',
  tools: '正在调用工具',
  finishing: '正在收尾本轮',
};
function age(sec) {
  if (sec < 60) return sec + ' 秒';
  return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
}
function Live({ live }) {
  // A stale heartbeat means the worker stopped reporting; say so instead of
  // showing a pulsing indicator that would otherwise look like progress.
  const stale = live.age_sec > 6;
  const text = (PHASES[live.phase] || '正在执行') + (live.names?.length ? '：' + live.names.join(' · ') : '');
  return (
    <article className={'fs-message live' + (stale ? ' stale' : '')} id="fs-live" role="status" aria-live="polite">
      <small>
        FlagScale{live.iteration > 0 ? ' · 第 ' + live.iteration + ' 轮' : ''} · {stale ? '已 ' + age(live.age_sec) + ' 无新进展' : '已运行 ' + age(live.elapsed_sec ?? live.age_sec)}
      </small>
      <p>
        <span className="fs-dot" aria-hidden="true" />
        {text}
      </p>
    </article>
  );
}
const Message = React.memo(function Message({ item: m }) {
  return (
    <article className={'fs-message ' + m.role}>
      <small>
        {{ user: '你', assistant: 'FlagScale', tools: '工具', error: '执行失败' }[m.role] || '提示'}
        {m.at ? ' · ' + new Date(m.at).toLocaleTimeString('zh-CN', { hour12: false }) : ''}
      </small>
      <p>{m.text}</p>
    </article>
  );
});

function Activity({ text, store }) {
  const active = useSyncExternalStore(store.subscribe, () => !!store.getSnapshot());
  return active ? null : <div className="fs-meta" id="fs-activity" role="status">{text}</div>;
}

function LiveStatus({ store, empty, scroll }) {
  const live = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useLayoutEffect(scroll, [scroll, live?.phase, live?.names, live?.iteration, live?.age_sec > 6]);
  return live ? <Live live={live} /> : empty ? <p className="fs-meta">暂无消息</p> : null;
}

const History = React.memo(function History({ items, live }) {
  const ref = useRef(null),
    follow = useRef(true);
  const scroll = useCallback(() => {
    if (follow.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, []);
  useLayoutEffect(scroll, [items, scroll]);
  // Older responses have no message ID and multiple events can share a timestamp.
  const occurrences = new Map();
  return (
    <div
      ref={ref}
      id="fs-history"
      className="fs-history"
      role="log"
      aria-label="最近会话消息"
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      }}
    >
      {items?.map((m) => {
        const base = m.id != null ? 'id:' + m.id : `${m.role}:${m.at || ''}`;
        const n = occurrences.get(base) || 0;
        occurrences.set(base, n + 1);
        return <Message key={base + ':' + n} item={m} />;
      })}
      <LiveStatus store={live} empty={!items?.length} scroll={scroll} />
    </div>
  );
});

function Composer({ row, busy, base, act, onSettings, setModelOpen }) {
  const [text, setText] = useState('');
  async function send() {
    if (await act('message', { text: text.trim() })) setText('');
  }
  if (row?.archived) {
    return <p className="fs-meta">已归档，仅可查看历史消息。恢复后可继续对话，不会自动执行任务。</p>;
  }
  return (
    <>
      <textarea
        id="fs-text"
        aria-label="发送给 FlagScale"
        rows={3}
        maxLength={12000}
        placeholder={row?.can_steer ? '输入补充要求，将在下一轮模型调用前插入当前执行；Ctrl + Enter 发送' : '输入跟进要求，Ctrl + Enter 发送'}
        value={text}
        disabled={busy || !row}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="fs-footer">
        <ModelButton
          id="chat-model"
          value={row?.session_model}
          base={base}
          disabled={busy || !row?.can_send}
          onClick={() => setModelOpen(true)}
        />
        <div className="fs-controls">
          {row?.status === 'failed' && (
            <>
              <button className="btn small" disabled={busy} onClick={onSettings}>
                检查模型连接
              </button>
              <button
                className="btn small"
                disabled={busy || !row.can_send}
                onClick={() => act('message', { text: retryText })}
              >
                重试上一轮
              </button>
            </>
          )}
          {['starting', 'running'].includes(row?.status) && (
            <button className="btn small" disabled={busy} onClick={() => act('interrupt')}>
              停止
            </button>
          )}
          <button
            id="fs-send"
            className="btn primary"
            disabled={busy || !(row?.can_send || row?.can_steer) || !text.trim()}
            onClick={send}
          >
            发送
          </button>
        </div>
      </div>
    </>
  );
}

export function Conversation({ id, project, onSettings, verifiedModel }) {
  const [row, setRow] = useSnapshot(null),
    [live] = useState(() => createStore(null)),
    [busy, setBusy] = useState(false),
    [modelOpen, setModelOpen] = useState(false),
    [feedback, setFeedback] = useState(''),
    [loadError, setLoadError] = useSnapshot(''),
    [error, setError] = useState(false);
  const lock = useRef(false),
    loading = useRef(false),
    revision = useRef(0),
    running = useRef(false);
  const accept = useCallback(({ live: heartbeat, ...data }, partial = false) => {
    // A heartbeat changes every second. Only LiveStatus needs every update.
    if (!partial || data.status != null) running.current = ['starting', 'running'].includes(data.status);
    if (!running.current) live.set(null);
    else if (!partial || heartbeat) live.set(shareJson(live.getSnapshot(), heartbeat));
    setRow(partial ? (row) => ({ ...row, ...data }) : data);
  }, [live, setRow]);
  const load = useCallback(async () => {
    if (lock.current || loading.current) return;
    const rev = ++revision.current;
    loading.current = true;
    try {
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('会话编号无效');
      const data = await request(scoped(sessionPath(id), project));
      if (data.id !== id) throw new Error('会话编号不匹配');
      if (rev === revision.current) {
        accept(data);
        setLoadError('');
      }
    } catch (e) {
      if (rev === revision.current) setLoadError(e.message);
    } finally {
      loading.current = false;
    }
  }, [id, project, accept, setLoadError]);
  useEffect(() => {
    load();
    let ticks = 0;
    const timer = setInterval(() => {
      // Idle sessions change rarely; a running turn reports live activity, so
      // poll it every second to keep the phase and elapsed time current.
      ticks += 1;
      if (!document.hidden && (running.current || ticks % 3 === 0)) load();
    }, 1000);
    return () => {
      clearInterval(timer);
      revision.current++;
    };
  }, [load]);
  async function act(op, body = {}) {
    if (lock.current || !row) return;
    if ((op === 'message' || op === 'model') && (!(row.can_send || (op === 'message' && row.can_steer)) || row.archived)) return;
    if (op === 'message' && !body.text) return;
    ++revision.current;
    lock.current = true;
    setBusy(true);
    setLoadError('');
    setFeedback('正在提交…');
    setError(false);
    try {
      const result = await post(`${sessionPath(id)}/${op}`, project, body);
      if (op === 'delete') {
        location.assign('/sessions#tab-flagscale');
        return;
      }
      if (result.id && result.id !== id) throw new Error('会话编号不匹配');
      accept(result, true);
      setFeedback(messages[op] || '');
      return true;
    } catch (e) {
      setError(true);
      setFeedback(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const base = verifiedModel ?? row?.default_model;
  return (
    <section className="fs-chat" id="fs-chat" aria-labelledby="fs-title">
      <div className="fs-head">
        <div className="fs-controls">
          <a className="btn small" href={scoped('/sessions', project)}>
            ← 返回工作流
          </a>
          <h2 id="fs-title">{row?.title || 'FlagScale 会话'}</h2>
          {row && <Pill status={row.status} archived={row.archived} />}
        </div>
        <div className="fs-controls">
          <a className="btn small" href="/sessions#tab-flagscale">
            会话列表
          </a>
          <SessionControls chat row={row} busy={busy} action={act} />
          <button className="btn small" disabled={busy} onClick={load}>
            刷新
          </button>
        </div>
      </div>
      <div className="fs-meta">
        {[
          project,
          row?.branch,
          row?.model && (row.can_send || row.archived ? '上轮模型 ' : '执行模型 ') + row.model,
          row?.local_only && '本地执行',
          row?.flagscale_session_id && '原生会话 ' + row.flagscale_session_id,
        ]
          .filter(Boolean)
          .join(' · ')}
      </div>
      {row?.prompt && (
        <details id="fs-prompt" className="fs-prompt">
          <summary>我们组装的 Prompt</summary>
          <pre>{row.prompt}</pre>
        </details>
      )}
      {row?.activity && <Activity text={row.activity} store={live} />}
      <History items={row?.messages} live={live} />
      <Notice error={loadError || error}>{loadError || feedback}</Notice>
      <Composer row={row} busy={busy} base={base} act={act} onSettings={onSettings} setModelOpen={setModelOpen} />
      {modelOpen && (
        <ModelPicker
          project={project}
          value={row?.session_model || ''}
          base={base}
          onClose={() => setModelOpen(false)}
          onSelect={(v) => {
            setModelOpen(false);
            if (v !== (row?.session_model || '')) act('model', { session_model: v });
          }}
        />
      )}
    </section>
  );
}
