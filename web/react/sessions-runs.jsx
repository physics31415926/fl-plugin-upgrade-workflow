import React, { memo, useMemo, useRef, useState } from 'react';
import { RefreshTime } from './polling';
import { workflowAction } from './workflow-guide';
import { Notice, conversationUrl, post, request, scoped, sessionPath } from './sessions-common';
import { Pill, PHASE_LABEL, checkpointLabel, checkpointNames, checkpoints, inferPhase, sName, staleCheckpoint, stepCaption, stepChips, wfType } from './sessions-status';

const when = (value) => value && new Date(value).toLocaleString('zh-CN');
const keyFor = (run) => JSON.stringify([run.project_id, run.executor, run.run_id]);
function checkpointMethod(label) {
  if (label === '精度对齐报告') return '人工复核';
  if (['差异分析', '兼容适配', '复现定位', '后端适配'].includes(label)) return 'AI 辅助审核';
  if (label === '范围确认') return '人工范围授权';
  if (label === '新版本支持模型测试') return '人工范围授权 + 自动核验';
  if (['环境准备', '版本基线', '回归验收', '定向验收', 'PR 与 CI 核查'].includes(label)) return '自动核验';
  return '';
}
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
function CheckpointReview({ run, entry, reload, onReviewed }) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const retry = entry.status === 'verified';
  const [verdict, setVerdict] = useState(retry ? 'verified' : '');
  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget, fields = form.elements;
    if (!form.reportValidity()) return;
    const body = { run_id: run.run_id, step: entry.step, attempt: entry.attempt,
      status: fields.verdict.value, confirmed: fields.confirmed.checked, review_key: fields.secret.value };
    if (body.status === 'verified' && (retry || fields.continue_after?.checked)) body.continue_after = true;
    fields.secret.value = '';
    setBusy(true);
    setMessage('');
    try {
      // The endpoint only accepts an explicit operator-UI request; a plain page
      // POST (or any Harness client) must not be able to sign a checkpoint.
      const result = await request(scoped('/api/workflow-checkpoint-review', run.project_id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FL-Operator-UI': 'checkpoint' },
        body: JSON.stringify(body),
      });
      const continuation = { queued:'已登记原会话续跑请求，尚未确认执行。', already_active:'原会话正在运行，未重复派发。',
        awaiting_scope:'仍需单独确认模型测试范围，未续跑。', finished:'已无后续步骤。', offline:'Harness 离线，未续跑。',
        unavailable:'原会话当前不可续跑。', review_only:'仅记录核验结果，未续跑。', already_requested:'已有续跑请求，未重复派发。' };
      onReviewed(`第 ${entry.step} 步 · 第 ${entry.attempt} 次：${body.status === 'verified' ? '人工审核通过。' : '已记录核验失败。'}${body.continue_after ? (continuation[result?.continuation?.state] || '未确认续跑，请检查原会话。') : '未发送续跑请求。'}`);
      await reload();
    } catch (err) { setMessage(err.message); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit} autoComplete="off"><fieldset disabled={busy}>
      <legend>人工审核 · 第 {entry.step} 步 · 第 {entry.attempt} 次尝试</legend>
      <p>单独审核不会唤醒空闲会话或授权后续模型测试。证据不足时请先补证，不要代签通过。</p>
      <label><input name="confirmed" type="checkbox" required /> 我已独立检查本次尝试的原始证据</label>
      <div className="field"><label>核验结论 <select name="verdict" value={verdict} onChange={e => setVerdict(e.target.value)} required disabled={retry}>
        <option value="" disabled>选择结论</option><option value="verified">通过</option><option value="failed">失败</option>
      </select></label></div>
      <div className="field"><label>本机审核密钥 <input name="secret" type="password" autoComplete="off" required /></label></div>
      {!retry && verdict === 'verified' && run.executor === 'harness' && run.session && <label><input type="checkbox" name="continue_after"/> 同时请求原 Harness 会话继续（不新建任务，不替代模型测试授权）</label>}
      <button className="btn" type="submit" disabled={busy || !verdict}>{busy ? '提交中…' : retry ? '请求原会话继续' : verdict === 'failed' ? '记录审核失败，保持阻塞' : verdict === 'verified' ? '审核通过，允许继续' : '请选择审核结论'}</button>
    </fieldset><Notice error>{message}</Notice></form>;
}
function CheckpointPreview({ run, c }) {
  const [busy, setBusy] = useState(false), [result, setResult] = useState(null), [error, setError] = useState('');
  async function preview() {
    if (busy) return;
    setBusy(true); setError(''); setResult(null);
    try {
      const r = await post('/api/workflow-checkpoint-preview', run.project_id, { run_id: run.run_id, step: c.step, attempt: c.attempt });
      if (r?.step !== c.step || r.attempt !== c.attempt || !Object.hasOwn(checkpointNames, r.status) || typeof r.reason !== 'string')
        throw new Error('复核结果与本次上报不匹配。');
      setResult(r);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return <div><button type="button" className="btn small" disabled={busy} onClick={preview}>{busy ? '复核中…' : '只读复核'}</button>
    <span> 仅预览，不修改记录或推进任务。</span>
    {result && <p role="status">只读预览：{result.review_method === 'ai' && 'AI 辅助审核 · '}{checkpointNames[result.status]} · {result.reason}</p>}
    <Notice error>{error}</Notice></div>;
}
function CheckpointOrigin({ c, autoAttempts, previewRun }) {
  const source = c.source === 'auto' ? (c.review_method === 'ai' ? 'AI 辅助审核' : '自动核验') : c.source === 'operator' ? '人工核验' : '执行者上报';
  return <><div>{source}{c.at && ` · ${when(c.at)}`}</div>
    {c.source === 'agent' && !autoAttempts.has(c.attempt) && <p>历史上报：本次尝试没有自动核验记录。</p>}
    {previewRun && c.source === 'agent' && <CheckpointPreview run={previewRun} c={c}/>}
    {c.source === 'auto' && c.reason && <p>核验原因：{c.reason}</p>}</>;
}
function PastCheckpoint({ c, autoAttempts, previewRun }) {
  const [open, setOpen] = useState(false);
  return <li>
    <strong>第 {c.attempt} 次 · {checkpointLabel(c)}</strong>
    <CheckpointOrigin c={c} autoAttempts={autoAttempts} previewRun={previewRun}/>
    <p>摘要：{c.summary || '未提供'}</p>
    <button type="button" className="btn small" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起历史证据' : '查看历史证据'}</button>
    {open && <pre>{c.evidence || '未提供'}</pre>}
  </li>;
}
const CheckpointStep = memo(function CheckpointStep({ run, entries, enabled, previewEnabled, reload, onReviewed }) {
  const c = entries.at(-1);
  const { autoAttempts, reviewed } = useMemo(() => {
    const autoAttempts = new Set(), reviewed = new Set();
    for (const entry of entries) {
      if (entry.source === 'auto') autoAttempts.add(entry.attempt);
      if (entry.source !== 'agent') reviewed.add(entry.attempt);
    }
    return { autoAttempts, reviewed };
  }, [entries]);
  const previewRun = entry => previewEnabled && !reviewed.has(entry.attempt) ? run : null;
  const stale = staleCheckpoint(run, c.step);
  const priorGate = run.checkpoint_gate?.blocked === true && run.checkpoint_gate.step < c.step;
  return <div className="checkpoint-step">
    <strong>第 {c.step} 步 · {c.label} / 第 {c.attempt} 次 · {stale ? `需重新上报（原记录：${checkpointNames[c.status]}）` : checkpointLabel(c)}</strong>
    <CheckpointOrigin c={c} autoAttempts={autoAttempts} previewRun={previewRun(c)}/>
    <p>摘要：{c.summary || '未提供'}</p>
    <pre>{c.evidence || '未提供'}</pre>
      {enabled && !stale && !c.record_only && c.status === 'reported' && (priorGate ?
        <p>请先核验第 {run.checkpoint_gate.step} 步，再审核本步。</p> : <CheckpointReview run={run} entry={c} reload={reload} onReviewed={onReviewed}/>)}
      {entries.length > 1 && <><h4>本步历史</h4><ol>{entries.slice(0, -1).reverse().map(entry =>
        <PastCheckpoint key={`${entry.attempt}/${entry.source}/${entry.status}`} c={entry} autoAttempts={autoAttempts} previewRun={previewRun(entry)}/>)}</ol></>}
    {c.status === 'reported' && !c.record_only && (c.config_missing ? <p>项目缺少自动核验所需的配置，本步仅记录原因，不阻塞后续步骤。请管理员按核验原因补全配置。</p> : <p>{!enabled && <>此页面仅供查看，无法提交人工审核。如需启用，请由操作员在可信本机终端运行 <code>python -I scripts/configure_checkpoint_review.py</code> 并按提示完成配置。不要在对话中输入审核口令。 </>}本步尚未通过。请按核验原因补充证据或检查审核配置。</p>)}
    {c.source === 'operator' && !stale && c.status === 'verified' && <p>本次人工审核已通过，允许继续。审核不会自动恢复会话；如会话空闲，请打开原会话继续。</p>}
    {enabled && c.source === 'operator' && !stale && !priorGate && c.status === 'verified' && run.executor === 'harness' && run.session && run.status === 'idle' && c.step < (run.steps?.length || 0) && run.checkpoint_gate?.step === c.step + 1 && <CheckpointReview run={run} entry={c} reload={reload} onReviewed={onReviewed}/>}
  </div>;
});

function checkpointSteps(run) {
  const groups = new Map();
  for (const c of checkpoints(run)) {
    if (!groups.has(c.step)) groups.set(c.step, []);
    groups.get(c.step).push(c);
  }
  return stepChips(run, groups).map((chip, i) => ({
    ...chip, method: checkpointMethod(chip.label), step: i + 1, entries: groups.get(i + 1) || [],
  }));
}

// Only the selected report needs a signature. A new attempt, verdict or
// invalidation must close the drawer and discard any pending review input.
function reportKey(run, chip) {
  const c = chip.entries.at(-1);
  return JSON.stringify([chip.step, chip.label, c?.attempt, c?.source, c?.status, staleCheckpoint(run, chip.step)]);
}

export const CheckpointButtons = memo(function CheckpointButtons({ run, enabled, previewEnabled, reload, selected, onSelect, onDetails }) {
  const id = React.useId(), runKey = keyFor(run);
  const [receipt, setReceipt] = useState(null);
  const onReviewed = React.useCallback(text => setReceipt({ run: runKey, text }), [runKey]);
  const steps = useMemo(() => checkpointSteps(run), [run]);
  const candidate = selected?.run === runKey && steps[selected.step - 1];
  const current = candidate && reportKey(run, candidate) === selected.key ? candidate : null;
  const action = onDetails && workflowAction(run);
  const target = action?.step && steps[action.step - 1];
  function toggle(chip) {
    onSelect(chip === current ? null : { run: runKey, step: chip.step, key: reportKey(run, chip) });
  }
  return <>
    {onDetails && run.executor && <div className="run-context">
      <span>{[run.branch, run.backend, run.target_vllm_ref, run.executor === 'harness' ? 'Harness' : 'FlagScale'].filter(Boolean).join(' · ')}</span>
      {action?.message && <button type="button" className="btn small"
        aria-expanded={target ? target === current : undefined}
        onClick={target ? () => toggle(target) : () => onDetails(runKey)}>
        {target ? '第 ' + target.step + ' 步 · ' : ''}{action.message}
      </button>}
    </div>}
    <div className="checkpoint-buttons chips" role="group" aria-label="步骤检查点">
      {steps.map(chip => <button key={chip.step} type="button" className={'chip ' + chip.cls}
        id={`${id}-${chip.step}`} aria-expanded={chip === current} aria-controls={chip === current ? `${id}-panel` : undefined}
        aria-label={[`第 ${chip.step} 步`, chip.label, chip.method, chip.caption].filter(Boolean).join(' · ')}
        onClick={() => toggle(chip)}>
        {chip.step < steps.length && <span className="step-link" aria-hidden="true"/>}
        <span className="chip-dot" aria-hidden="true">{{ done: '✓', fail: '✕', review: '?' }[chip.cls] || chip.step}</span>
        <span className="chip-lbl">{[chip.label, chip.method, chip.caption].filter(Boolean).join(' · ')}</span>
      </button>)}
    </div>
    {current && <section key={selected.key} className="drawer checkpoint-history" id={`${id}-panel`} aria-labelledby={`${id}-${current.step}`}>
      {current.entries.length ? <CheckpointStep run={run} entries={current.entries} enabled={enabled} previewEnabled={previewEnabled} reload={reload} onReviewed={onReviewed}/> :
        <><strong>第 {current.step} 步 · {current.label}</strong><p>本步骤暂无检查点记录。</p></>}
      {current.label === '环境准备' && <p>自动核验需提供环境探针：<code>env &lt;probe_id&gt; &lt;40位提交SHA&gt;</code>。回归测试不能替代环境探针。</p>}
      {current.method === 'AI 辅助审核' && <p>请提供 <code>review &lt;40位基线SHA&gt; &lt;40位候选SHA&gt;</code>。{current.label === '复现定位' && '复现定位还需独立实测证据。'}AI 审核通过后无需人工再次确认。</p>}
      {current.label === '新版本支持模型测试' && <p>请先由人工授权模型和测试范围；授权不代表测试通过。</p>}
      {onDetails && run.retry_step === current.step && <button type="button" className="btn small"
        onClick={() => onDetails(runKey)}>查看第 {current.step} 步的恢复选项</button>}
    </section>}
    {receipt?.run === runKey && <p role="status">{receipt.text}</p>}
  </>;
});
function AgentDetail({ run, online, reload, scope, setScope }) {
  const gate = run.checkpoint_gate?.blocked === true ? run.checkpoint_gate : null;
  const modelStep = (run.steps || []).indexOf('新版本支持模型测试') + 1;
  const blocksConfirm = gate && (!modelStep || gate.step < modelStep);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState(false);
  async function action(op) {
    if (busy || (op === 'confirm' && blocksConfirm)) return;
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
      {run.prompt && (
        <details id="run-prompt" className="fs-prompt">
          <summary>我们组装的 Prompt</summary>
          <pre>{run.prompt}</pre>
        </details>
      )}
      {gate && <p role="status" className="notice">第 {gate.step} 步「{gate.label}」：{({ missing: '尚无检查点', reported: '已上报，待核验', failed: '核验失败', stale: '上游已重报，需重新核验' })[gate.status] || '尚未核验'}。此步通过核验后才能进入后续步骤。</p>}
      {run.retry_step ? (
        <button className="btn small" disabled={busy || !online} onClick={() => action('retry_step')}>
          从第 {run.retry_step} 步恢复
        </button>
      ) : null}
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
          <button className="btn small" disabled={busy || !!blocksConfirm} onClick={() => action('confirm')}>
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
const RunItem = memo(function RunItem({ run, project, reload, online, enabled, previewEnabled, open, onToggle, selectedStep, onStep, hidden }) {
  // Keep the draft when the drawer closes, scoped to this run's React key.
  const [scope, setScope] = useState('');
  const progress = stepCaption(run);
  return (
    <article className="run-item" hidden={hidden}>
      <header className="run-top">
        <strong>{run.label || run.project_id} · {wfType(run)}</strong>
        <Pill status={run.status} />
        {progress && <span className="run-progress">{progress}</span>}
        <button type="button" className="btn small run-more" aria-expanded={open}
          onClick={() => onToggle(open ? null : keyFor(run))}>{open ? '收起运行信息' : '运行信息'}</button>
      </header>
      <CheckpointButtons run={run} enabled={run.executor === 'harness' && enabled}
        onDetails={onToggle}
        previewEnabled={run.executor === 'harness' && previewEnabled}
        reload={reload} selected={selectedStep} onSelect={onStep} />
      {open && (
        <div className="drawer">
          {run.executor ? (
            <AgentDetail run={run} online={online} reload={reload} scope={scope} setScope={setScope} />
          ) : (
            <LegacyDetail run={run} project={project} />
          )}
        </div>
      )}
    </article>
  );
});

export function WorkflowRuns({ resource, project, onCreate }) {
  const { data, error, reload } = resource,
    [selected, setSelected] = useState(null),
    [selectedStep, setSelectedStep] = useState(null);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const runs = data?.runs || [];
  const actions = useMemo(() => runs.map(run => workflowAction(run)), [runs]);
  const needsAttention = actions.filter(action => action.attention).length;
  return (
    <>
      <Notice error>{error && 'Workflow 数据获取失败：' + error}</Notice>
      <div className="run-summary">
        <h2>步骤概览</h2>
        <div className="run-metrics">
          <div className="stats-row">
            {[
              ['运行总数', runs.length],
              ['运行中', actions.filter(a => a.active).length, 'accent'],
              ['已通过', actions.filter(a => a.passed).length, 'ok'],
              ['待处理', needsAttention, 'err'],
              ['待人工确认', runs.filter(run => run.status === 'waiting_approval').length, 'warn'],
            ].map(([name, n, color]) => (
              <div className="stat" key={name}>
                <div className="stat-val" style={color ? { color: `var(--${color})` } : undefined}>
                  {data ? n : '—'}
                </div>
                <div className="stat-lbl">{name}</div>
              </div>
            ))}
          </div>
          <button type="button" className="btn small" aria-pressed={attentionOnly}
            onClick={() => setAttentionOnly(value => !value)}>{attentionOnly ? '显示全部' : '只看待处理'}</button>
          <span className="refresh-ts"><RefreshTime store={resource.updated} prefix="已更新 "/></span>
        </div>
      </div>
      <div className="run-list">
        {runs.map((run, index) => {
          const key = keyFor(run);
          return <RunItem key={key} run={run} project={project} reload={reload}
            hidden={attentionOnly && !actions[index].attention}
            online={data.harness_online === true} enabled={data.checkpoint_review_enabled === true}
            previewEnabled={data.checkpoint_preview_enabled === true}
            open={key === selected} onToggle={setSelected}
            selectedStep={selectedStep?.run === key ? selectedStep : null} onStep={setSelectedStep} />;
        })}
        {!runs.length && !error && (data ? <div className="nwf-start">
          <strong>暂无 Workflow 运行数据</strong>
          <span>版本升级 · 单后端适配 · 精度对齐</span>
          <button type="button" className="btn primary" onClick={onCreate}>新建 Workflow</button>
        </div> : <div className="empty">正在加载…</div>)}
        {!!runs.length && attentionOnly && !needsAttention && <div className="empty">暂无待处理的运行</div>}
      </div>
    </>
  );
}
