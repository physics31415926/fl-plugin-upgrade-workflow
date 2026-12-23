import React, { useRef, useState } from 'react';
import { Notice, conversationUrl, post, request, scoped, sessionPath } from './sessions-common';
import { Pill, PHASE_LABEL, inferPhase, sName, stepChips, wfType } from './sessions-status';

const when = (value) => value && new Date(value).toLocaleString('zh-CN');
const keyFor = (run) => JSON.stringify([run.project_id, run.executor, run.run_id]);
function Meta({ fields }) {
  return (
    <dl className="meta-grid">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="mono">{value || '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
function AgentDetail({ run, online, reload, scope, setScope }) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState(false);
  async function action(op) {
    if (busy) return;
    if (op === 'confirm' && !scope.trim()) {
      setMessage('请填写模型和测试范围');
      setError(true);
      return;
    }
    setBusy(true);
    setError(false);
    try {
      if (op === 'archive') await post(`${sessionPath(run.task_id)}/archive`, run.project_id, {});
      else
        await post('/api/workflow-control', run.project_id, {
          op,
          run_id: run.run_id,
          ...(op === 'confirm' ? { confirmed: true, scope: scope.trim() } : {}),
        });
      if (op === 'confirm') setScope('');
      setMessage(op === 'archive' ? '已归档，可在「FlagScale 会话 → 已归档」中恢复。' : '请求已登记');
      await reload();
    } catch (e) {
      setError(true);
      setMessage(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h3>{wfType(run)}</h3>
      <Meta
        fields={[
          ['项目', run.label],
          ['执行方式', run.executor],
          ['目标分支', run.branch],
          ['运行编号', run.run_id],
          ['目标版本', run.target_vllm_ref],
          ['插件基线', run.plugin_base_sha],
          ['Skill', run.skill],
          ['状态', sName(run.status)],
          ['创建时间', when(run.started_at)],
          ['会话或任务', run.session || run.task_id],
          ['后端', run.backend],
          ['已确认范围', run.approval?.scope],
        ]}
      />
      {run.executor === 'harness' ? (
        <>
          {run.session && (
            <button className="btn small" disabled={busy} onClick={() => action('open')}>
              在 Harness 打开原会话
            </button>
          )}
          <p className="refresh-ts">
            {!online
              ? 'Harness 未连接。请打开已安装新版插件的桌面端。'
              : {
                  unavailable: '会话不存在、已归档或不属于该项目。',
                  opened: '已在 Harness 打开原会话。',
                  pending: '正在打开…',
                  expired: '打开请求已过期。',
                }[run.open_result] || '会话空闲不代表验收通过。'}
          </p>
        </>
      ) : (
        run.task_id && (
          <>
            <a className="btn small" href={conversationUrl(run.project_id, run.task_id)}>
              打开 FlagScale 会话
            </a>{' '}
            <button
              className="btn small"
              disabled={busy || ['running', 'starting', 'interrupting', 'queued'].includes(run.status)}
              onClick={() => action('archive')}
            >
              归档会话
            </button>
          </>
        )
      )}
      {run.status === 'waiting_approval' && !run.approval && (
        <>
          <div className="field">
            <label htmlFor="scope-draft">请查看原会话的模型清单，人工确认后才继续测试</label>
            <textarea
              id="scope-draft"
              maxLength={500}
              rows={2}
              placeholder="模型与修订、场景、后端和测试范围。使用设备需明确授权。"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            />
          </div>
          <button className="btn small" disabled={busy} onClick={() => action('confirm')}>
            确认范围并继续
          </button>
        </>
      )}
      <Notice error={error}>{message}</Notice>
    </>
  );
}
function LegacyDetail({ run, project }) {
  const [log, setLog] = useState(''),
    order = useRef(0);
  async function load(name, attempt) {
    const seq = ++order.current;
    setLog('正在加载日志…');
    try {
      const data = await request(
        scoped(
          '/api/logs?' + new URLSearchParams({ platform: name, attempt, tail: 150 }),
          run.project_id || project,
        ),
      );
      if (order.current === seq)
        setLog(
          Array.isArray(data.lines) ? data.lines.join('\n') : data.lines || data.log || '（无日志内容）',
        );
    } catch (e) {
      if (order.current === seq) setLog(e.message);
    }
  }
  const platforms = Object.entries(run.platforms || {});
  return (
    <>
      <Meta
        fields={[
          ['项目', run.label || run.project_id],
          ['运行编号', run.run_id && '#' + run.run_id],
          ['状态', <Pill status={run.status} />],
          ['当前阶段', PHASE_LABEL[run.phase || inferPhase(run)] || run.phase],
          ['目标 vLLM', run.target_vllm_ref || run.target_vllm_commit],
          ['插件基线', run.plugin_base_sha],
          ['开始时间', when(run.started_at)],
          ['结束时间', when(run.finished_at)],
        ]}
      />
      <div className="table-wrap">
        <table className="plat-table">
          <thead>
            <tr>
              {['平台', '类型', '状态', '尝试', '验收证据', '错误', '日志'].map((s) => (
                <th key={s}>{s}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {platforms.map(([name, p]) => {
              const attempts = p.attempts || (p.attempt ? [p.attempt] : [{}]),
                last = attempts.at(-1) || {};
              return (
                <tr key={name}>
                  <td>{name}</td>
                  <td>{p.kind}</td>
                  <td>
                    <Pill status={p.status} />
                  </td>
                  <td>第 {attempts.length} 次</td>
                  <td>
                    {last.tests_executed || 0} 执行 / {last.tests_passed || 0} 通过 / {last.tests_failed || 0}{' '}
                    失败
                  </td>
                  <td className="mono">{last.error?.slice(0, 100)}</td>
                  <td>
                    {(last.log_file || last.log) && (
                      <button className="btn small" onClick={() => load(name, last.number || 1)}>
                        日志
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {!platforms.length && (
              <tr>
                <td colSpan={7}>无平台数据</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {log && <pre className="log-box">{log}</pre>}
    </>
  );
}
export function WorkflowRuns({ resource, project }) {
  const { data, error, reload } = resource,
    [selected, setSelected] = useState(null),
    [drafts, setDrafts] = useState({});
  const runs = data?.runs || [],
    count = (...values) => runs.filter((r) => values.includes(r.status)).length;
  const [stamp, setStamp] = useState('');
  React.useEffect(() => {
    if (data) setStamp(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
  }, [data]);
  return (
    <>
      <Notice error>{error && 'Workflow 数据获取失败：' + error}</Notice>
      <div className="run-summary">
        <h2>步骤概览</h2>
        <div className="run-metrics">
          <div className="stats-row">
            {[
              ['运行总数', runs.length],
              ['运行中', count('running', 'preparing', 'pausing', 'pending', 'queued'), 'accent'],
              ['已通过', count('passed', 'completed'), 'ok'],
              ['失败/待处理', count('failed', 'blocked', 'cancelled', 'error'), 'err'],
              ['待人工确认', count('waiting_approval'), 'warn'],
            ].map(([name, n, color]) => (
              <div className="stat" key={name}>
                <div className="stat-val" style={color ? { color: `var(--${color})` } : undefined}>
                  {data ? n : '—'}
                </div>
                <div className="stat-lbl">{name}</div>
              </div>
            ))}
          </div>
          <span className="refresh-ts">{stamp && '已更新 ' + stamp}</span>
        </div>
      </div>
      <div className="run-list">
        {runs.map((run) => {
          const key = keyFor(run),
            open = key === selected;
          return (
            <article className="run-item" key={key}>
              <button
                type="button"
                className="run-toggle"
                aria-expanded={open}
                onClick={() => setSelected(open ? null : key)}
              >
                <span className="run-top">
                  <strong>
                    {run.label || run.project_id} · {wfType(run)}
                  </strong>
                  <Pill status={run.status} />
                  <span className="run-more">{open ? '收起' : '详情'}</span>
                </span>
                <span className="chips">
                  {stepChips(run).map((chip, i) => (
                    <span key={i} className={'chip ' + chip.cls}>
                      <span className="chip-dot">
                        {{ done: '✓', fail: '✕', review: '?' }[chip.cls] || i + 1}
                      </span>
                      <span className="chip-lbl">{chip.label}</span>
                    </span>
                  ))}
                </span>
              </button>
              {open && (
                <div className="drawer">
                  {run.executor ? (
                    <AgentDetail
                      run={run}
                      online={data.harness_online === true}
                      reload={reload}
                      scope={drafts[key] || ''}
                      setScope={(scope) => setDrafts((d) => ({ ...d, [key]: scope }))}
                    />
                  ) : (
                    <LegacyDetail run={run} project={project} />
                  )}
                </div>
              )}
            </article>
          );
        })}
        {!runs.length && <div className="empty">{data ? '暂无 Workflow 运行数据' : '正在加载…'}</div>}
      </div>
    </>
  );
}
