import React, { useEffect, useRef, useState } from 'react';
import { workflowTypes } from './sessions-status';
import { creationSpec, precisionFields, workflowGoal, workflowPlan } from './workflow-guide';
import {
  ModelButton,
  ModelPicker,
  Notice,
  conversationUrl,
  post,
  readSettings,
  request,
  scoped,
  useResource,
} from './sessions-common';

const presets = {
  sglang: [
    'v0.4.9',
    'v0.4.8',
    'v0.4.7',
    'v0.4.6',
    'v0.4.5',
    'v0.4.4',
    'v0.4.3',
    'v0.4.2',
    'v0.4.1',
    'v0.4.0',
  ],
  vllm: [
    'v0.8.5',
    'v0.8.4',
    'v0.8.3',
    'v0.7.3',
    'v0.7.2',
    'v0.6.6.post1',
    'v0.6.5',
    'v0.5.5',
    'v0.5.4.post1',
    'v0.5.1',
    'v0.4.2',
  ],
};
const machineUsable = (p) => p.role === 'compute' && !p.configuration_error;
const machineLabel = (p) =>
  (p.label || p.id) + (machineUsable(p) ? '' : ' （不可用）') +
  (p.has_workspace ? '' : ' · 未配置工作目录') + (p.stale ? ' · 缓存已过期' : '');
function Field({ id, label, hint, children, full }) {
  return (
    <div className={'field' + (full ? ' field-full' : '')}>
      <label htmlFor={id}>
        {label} {hint && <span className="hint">{hint}</span>}
      </label>
      {children}
    </div>
  );
}
function ProjectForm({ project, plans, online, onStarted, verifiedModel }) {
  const pid = project.id;
  const [initial] = useState(() => {
    const params = new URLSearchParams(location.search);
    const kind = params.get('kind');
    if (params.get('project') !== pid || !Object.hasOwn(workflowTypes, kind)) return {};
    return { kind, branch: params.get('branch'), backend: params.get('backend'),
      executor: params.get('executor') === 'flagscale' ? 'flagscale' : 'harness' };
  });
  const branches = useResource(scoped('/api/branches', pid)),
    tags = useResource(scoped('/api/upstream-tags', pid));
  const [chosenBranch, setBranch] = useState(null),
    [kind, setKind] = useState(initial.kind || 'version_upgrade'),
    [executor, setExecutor] = useState(initial.executor || 'harness');
  const allBranches =
    branches.data?.branches || [project.status?.branch || branches.data?.branch].filter(Boolean);
  const preferred = initial.branch || project.status?.branch || branches.data?.branch;
  const missingBranch = initial.branch && branches.data && !allBranches.includes(initial.branch) && chosenBranch === null;
  const branch =
    chosenBranch ?? (missingBranch ? '' : branches.data && (allBranches.includes(preferred) ? preferred : allBranches[0])) ?? '';
  const details = useResource(
    branch ? scoped('/api/branch-status?branch=' + encodeURIComponent(branch), pid) : null,
  );
  const detail = details.data?.branch === branch ? details.data : null,
    head = detail?.head?.slice(0, 12) || '';
  const [manualUpstream, setUpstream] = useState(null),
    [backend, setBackend] = useState(initial.backend || (initial.kind && initial.kind !== 'version_upgrade' ? '' : 'cuda')),
    [precision, setPrecision] = useState({}),
    [machine, setMachine] = useState(''),
    [dry, setDry] = useState(false),
    [model, setModel] = useState(''),
    [picker, setPicker] = useState(false),
    [defaultModel, setDefault] = useState('');
  const version = project.status?.upstream_version,
    upstream = manualUpstream ?? detail?.upstream_version ?? '';
  const versions = [
    ...new Set([
      ...(version ? [/^v/i.test(version) ? version : 'v' + version] : []),
      ...presets[/sglang/i.test(pid + ' ' + project.label) ? 'sglang' : 'vllm'],
      ...(tags.data?.tags || []),
    ]),
  ];
  const isUpgrade = kind === 'version_upgrade';
  const profiles = useResource(scoped('/api/task-options', pid));
  const machines = profiles.data?.machine_profiles || [];
  const backends = [
    ...new Set(
      [
        ...(isUpgrade ? ['cuda'] : []),
        ...(detail?.backends || []).map((b) => (typeof b === 'string' ? b : b.id)),
        ...(profiles.data?.backends || []),
      ].filter(Boolean),
    ),
  ].sort();
  const activeBackend = backends.includes(backend) ? backend : '';
  const backendIssue = !activeBackend && workflowTypes[kind] + '需要选择一个目标后端。';
  const choices = machines.filter((p) => p.backend === activeBackend && profiles.data?.backends?.includes(activeBackend));
  const chosen = choices.find((p) => p.id === machine && machineUsable(p));
  const [drafts, setDrafts] = useState({}),
    [response, setResponse] = useState(null),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState(''),
    [failed, setFailed] = useState(false),
    [busy, setBusy] = useState(false);
  const flag = executor === 'flagscale';
  const target = JSON.stringify([pid, kind, branch, activeBackend]);
  const scope = new URLSearchParams({ project: pid, kind, branch, upstream: upstream.trim(), backend: activeBackend, head, goal: '' }).toString();
  const preview = response?.scope === scope ? response : null;
  const draft = drafts[kind];
  const editing = draft && !draft.useTemplate;
  const goal = editing ? draft.text : preview?.prompt || '';
  const submittedGoal = workflowGoal(kind, goal, precision);
  const spec = creationSpec(kind, project);
  if (plans?.[kind]?.length) spec.steps = plans[kind];
  if (preview?.skill) spec.skill = preview.skill;
  // A full edited prompt is sent verbatim. Its embedded branch and backend
  // must be reviewed when the target changes. Short goals are wrapped afresh.
  const stale = editing && goal.trim() && (draft.target !== target ||
    (goal.trim().startsWith('本次任务：') && draft.scope !== scope));
  function updateDraft(value) {
    setDrafts(prev => ({ ...prev, [kind]: value }));
    setResult('');
  }
  useEffect(() => { setResult(''); }, [scope, executor, dry, machine, model, precision]);
  useEffect(() => {
    let live = true;
    if (flag)
      readSettings(pid)
        .then((s) => live && setDefault(s.model))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [pid, flag]);
  useEffect(() => {
    let live = true;
    if (!branch || !activeBackend) return;
    const timer = setTimeout(async () => {
      try {
        const data = await request('/api/workflow-preview?' + scope);
        if (live) setResponse({ scope, prompt: data?.prompt || '', skill: data?.skill });
      } catch (error) {
        if (live) {
          setResponse({ scope, error: error.message });
          setResult('');
        }
      }
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [scope, revision, branch, activeBackend]);
  const lock = useRef(false);
  async function submit(e) {
    e.preventDefault();
    if (lock.current) return;
    setFailed(false);
    try {
      if (!branch || /\s/.test(branch) || branch.startsWith('-')) throw new Error('请选择有效的目标分支。');
      if (backendIssue) throw new Error(backendIssue);
      if (stale) throw new Error('请先核对提示词中的目标。');
      if (preview?.error) throw new Error(preview.error);
      const limit = submittedGoal.startsWith('本次任务：') ? 8000 : 5000;
      if (submittedGoal.length > limit) throw new Error('当前目标最多允许 ' + limit + ' 个字符。');
      if (dry) {
        setResult('表单检查通过，未启动运行。未执行环境探测、测试或验收。');
        return;
      }
      lock.current = true;
      setBusy(true);
      setResult('正在提交…');
      const workflow = {
        request_id: crypto.randomUUID().replaceAll('-', ''),
        kind,
        upstream: upstream.trim(),
        backend: activeBackend,
        head,
      };
      if (!flag)
        await post('/api/workflow-control', pid, {
          op: 'create',
          branch,
          goal: submittedGoal,
          ...workflow,
          machine: chosen ? machineLabel(chosen) : '',
        });
      else {
        const created = await post('/api/codex-sessions', pid, {
          provider: 'flagscale',
          profile_id: chosen?.id || '',
          branch,
          goal: submittedGoal || (kind === 'precision_check' ? '按任务范围完成推理精度对齐。' : '按任务范围完成适配和验收。'),
          session_model: model,
          start: true,
          workflow,
        });
        if (created.id) {
          location.assign(conversationUrl(pid, created.id));
          return;
        }
      }
      setResult('已登记运行 #' + workflow.request_id.slice(0, 8));
      onStarted();
    } catch (e) {
      setFailed(true);
      setResult(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <form className="nwf-layout" onSubmit={submit}>
      <div className="nwf-form-card">
      <h3>配置 Workflow 运行 · {project.label || pid}</h3>
      <div className="nwf-form-grid">
        <Field id="nwf-wf-type" label="Workflow 类型">
          <select
            id="nwf-wf-type"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setResult('');
              setBackend(e.target.value === 'version_upgrade' ? 'cuda' : '');
              setMachine('');
            }}
          >
            {Object.entries(workflowTypes).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </Field>
        <Field id="nwf-branch" label={spec.branch}>
          <select
            id="nwf-branch"
            disabled={!branches.data}
            value={branch}
            onChange={(e) => {
              setBranch(e.target.value);
              setUpstream((v) => (v === detail?.upstream_version ? null : v));
              setMachine('');
            }}
          >
            {missingBranch && <option value="">原分支不可用，请重新选择</option>}
            {allBranches.length ? (
              allBranches.map((b) => <option key={b}>{b}</option>)
            ) : (
              <option value="">
                {branches.error ? '（分支列表加载失败）' : branches.data ? '暂无分支' : '正在加载分支…'}
              </option>
            )}
          </select>
        </Field>
        <Field id="nwf-upstream" label={spec.version}>
          <input
            id="nwf-upstream"
            type="text"
            list="nwf-upstream-list"
            placeholder="如 v0.8.5"
            autoComplete="off"
            value={upstream}
            onChange={(e) => setUpstream(e.target.value)}
          />
          <datalist id="nwf-upstream-list">
            {versions.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </Field>
        <Field id="nwf-head" label="插件仓库 HEAD">
          <input type="text" className="mono" id="nwf-head" readOnly value={head || '—'} />
        </Field>
        <Field id="nwf-backend" label="目标后端" hint="必选">
          <select
            id="nwf-backend"
            aria-invalid={!!backendIssue}
            aria-describedby={backendIssue ? 'nwf-backend-error' : undefined}
            value={activeBackend}
            onChange={(e) => {
              setBackend(e.target.value);
              setMachine('');
            }}
          >
            {!activeBackend && <option value="">请选择目标后端</option>}
            {backends.map((b) => {
              const hosts = machines.filter((p) => p.backend === b);
              return (
                <option key={b} value={b}>
                  {isUpgrade && b === 'cuda' ? 'NVIDIA CUDA' : b}
                  {hosts.length ? `（${hosts.length} 台已缓存）` : ''}
                </option>
              );
            })}
          </select>
          {backendIssue && <span className="nwf-error" id="nwf-backend-error">{backendIssue}</span>}
        </Field>
        <Field id="nwf-machine" label="执行机器" hint="可选">
          <select
            id="nwf-machine"
            value={chosen?.id || ''}
            disabled={!choices.length || !!profiles.error}
            onChange={(e) => setMachine(e.target.value)}
          >
            <option value="">
              {!activeBackend
                ? '请先选择后端'
                : profiles.error
                  ? '未指定（设备缓存读取失败）'
                  : profiles.data
                    ? (choices.length ? '未指定' : '未指定（设备缓存中没有此后端的机器）')
                    : '正在读取设备缓存…'}
            </option>
            {choices.map((p) => (
              <option key={p.id} value={p.id} disabled={!machineUsable(p)}>
                {machineLabel(p)}
              </option>
            ))}
          </select>
        </Field>
        <Field id="nwf-executor" label="执行方式">
          <select id="nwf-executor" value={executor} onChange={(e) => setExecutor(e.target.value)}>
            <option value="harness">Harness 原生会话</option>
            <option value="flagscale">FlagScale</option>
          </select>
          <span className="hint">
            {flag
              ? '独立创建 FlagScale 任务，需要配置 Agent 和 API。未选择机器时仅在本地执行。'
              : online
                ? 'Harness 已连接，可直接在网页创建项目会话。'
                : 'Harness 未连接。请启动桌面端，或选择 FlagScale 独立运行。'}
          </span>
        </Field>
        {flag && (
          <Field id="nwf-model" label="会话模型">
            <ModelButton
              id="nwf-model"
              value={model}
              base={verifiedModel ?? defaultModel}
              onClick={() => setPicker(true)}
            />
          </Field>
        )}
        <div className="field">
          <span>运行模式</span>
          <label className="toggle-row">
            <input type="checkbox" id="nwf-dryrun" checked={dry} onChange={(e) => setDry(e.target.checked)} />
            <span>模拟运行 · 仅检查表单</span>
          </label>
        </div>
        {kind === 'precision_check' && <>
          <div className="nwf-precision">精度验收范围<small>选填，提交时追加到目标</small></div>
          {precisionFields().map(([id, label, placeholder]) => (
            <Field key={id} id={'nwf-precision-' + id} label={label}>
              <input type="text" id={'nwf-precision-' + id} maxLength={240} placeholder={placeholder}
                value={precision[id] || ''} onChange={e => setPrecision({ ...precision, [id]: e.target.value })} />
            </Field>
          ))}
        </>}
        <Field full id="nwf-goal" label="目标与验收要求">
          <span className="nwf-check">{spec.guide}</span>
          {preview?.error && <Notice error>
            提示词生成失败。{preview.error}{' '}
            <button type="button" className="btn small" onClick={() => {
              setResponse(null);
              setRevision(n => n + 1);
            }}>重新生成</button>
          </Notice>}
          <textarea
            id="nwf-goal"
            rows={5}
            maxLength={8000}
            placeholder={kind === 'precision_check' ? '填写待测模型、参考部署、用例和数值容差' : '填写任务范围、验收目标和执行限制'}
            value={goal}
            onChange={e => updateDraft({ text: e.target.value,
              scope: editing ? draft.scope : scope, target: editing ? draft.target : target })}
          />
          {stale && <Notice error>
            运行目标已变化，草稿仍保留原内容。请核对分支、后端、版本和基线，或使用当前模板。
            <button type="button" className="btn small" onClick={() => updateDraft({ ...draft, scope, target })}>已核对，保留草稿</button>
          </Notice>}
          {preview?.prompt && <div className="nwf-draft">
            <span className="hint">{editing ? '已保留手动编辑的内容。' : '已自动填写提示词。可直接修改。'}</span>
            {draft && <button type="button" className="btn small" onClick={() => updateDraft({ ...draft, useTemplate: editing })}>
              {editing ? '使用当前模板' : '恢复手动草稿'}
            </button>}
          </div>}
        </Field>
      </div>
        <div className="nwf-actions">
          <button id="nwf-submit" className="btn primary nwf-submit" disabled={busy || !branch || !branches.data || !!backendIssue || !!stale || !!preview?.error}>
            {dry ? '检查表单' : '启动 Workflow 运行'}
          </button>
          {result ? <small role="status" className={failed ? 'nwf-error' : 'nwf-success'}>{result}</small> :
            <span className={backendIssue || stale || preview?.error ? 'nwf-error' : 'hint'}>
              {backendIssue || (stale ? '请先核对提示词中的目标。' : preview?.error ? '请先重新生成提示词。' :
                dry ? '只校验表单，不创建会话或连接设备。' : '启动前请确认代码树干净、目标 commit 存在')}
            </span>}
        </div>
      </div>
      {workflowPlan(React.createElement, spec, { backend: activeBackend, machine: chosen?.label || chosen?.id,
        executor: flag ? 'FlagScale' : 'Harness' })}
      {picker && (
        <ModelPicker
          value={model}
          base={verifiedModel ?? defaultModel}
          project={pid}
          onClose={() => setPicker(false)}
          onSelect={(v) => {
            setModel(v);
            setPicker(false);
          }}
        />
      )}
    </form>
  );
}
export function CreateWorkflow({ project, selected, setSelected, ...props }) {
  const projects = useResource('/api/projects');
  const choices = (projects.data?.projects || []).filter((p) => p.engine),
    current = choices.find((p) => p.id === (selected || project)) || choices[0];
  useEffect(() => {
    if (current && current.id !== selected) setSelected(current.id);
  }, [current?.id, selected, setSelected]);
  return (
    <>
      <Notice error>{projects.error}</Notice>
      <p className="nwf-section-label">选择项目</p>
      <div className="nwf-proj-row">
        {choices.map((p) => (
          <button
            key={p.id}
            type="button"
            className={'nwf-proj-btn' + (p.id === current?.id ? ' selected' : '')}
            aria-pressed={p.id === current?.id}
            disabled={!p.id}
            onClick={() => setSelected(p.id)}
          >
            <span className="nwf-proj-btn-name">{p.label || p.id}</span>
            <span className="nwf-proj-btn-status ok">已配置</span>
          </button>
        ))}
        {!choices.length &&
          (projects.data ? '暂无可用项目，请在 projects.json 中配置 workflow_config。' : '正在加载…')}
      </div>
      {current && (
        <ProjectForm key={current.id} project={current} {...props} />
      )}
    </>
  );
}
