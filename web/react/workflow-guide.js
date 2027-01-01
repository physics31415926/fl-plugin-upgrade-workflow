// Shared by the web dashboard and both offline plugin pages. Only use the
// server's first blocking gate. A recorded measurement is not a verdict.
export function workflowAction(run, english = false) {
  const { status } = run;
  const gate = run.checkpoint_gate?.blocked === true ? run.checkpoint_gate : null;
  const state = gate?.status || run.checkpoint;
  const step = gate?.step ?? run.step?.current;
  const label = gate?.label || run.step?.label;
  const active = ['accepted', 'running', 'preparing', 'pausing', 'pending', 'queued', 'starting'].includes(status);
  const task = (zh, en, checkpoint = false) => ({
    active, attention: true, message: english ? en : zh,
    step: checkpoint && Number.isInteger(step) && step > 0 ? step : null,
  });
  if (status === 'disconnected') return task('重新连接 Harness，确认原会话进度', 'Reconnect Harness and check the original session');
  if (status === 'waiting_approval' && (!state || (state === 'missing' && label === '新版本支持模型测试'))) {
    return task('查看模型清单，确认本次测试范围', 'Review the model list and authorize the test scope');
  }
  if (state === 'failed') return task('查看核验原因，修复后重新上报', 'Inspect the failed check, fix it and report again', true);
  if (state === 'stale') return task('上游结果已变更，请重新验证本步', 'Recheck this step against the new upstream result', true);
  if (state === 'reported') {
    if (label === '精度对齐报告') return task('人工复核精度报告和四项验收证据', 'Review the precision report and all four evidence groups', true);
    if (label === '范围确认') return task('核对目标后端和适配范围', 'Review the target backend and scope', true);
    return task('查看核验理由，补充证据或申请复核', 'Check the review notes and supply evidence or request review', true);
  }
  if (['failed', 'error', 'cancelled', 'blocked', 'interrupted', 'paused', 'waiting_input'].includes(status)) {
    return task('检查原运行的中断原因和最后一步', 'Inspect the last step and why the run stopped');
  }
  if (!active && state === 'missing') return task('回到原会话，补充本步结果和证据', 'Report the result and evidence in the original session');
  return { active, attention: false, passed: status === 'passed' && !state };
}

export function workflowGuide(kind, english = false) {
  if (kind === 'precision_check') return english
    ? 'Specify the model revision, same-framework vanilla reference at the same version, shared inputs and tolerances. Review generation, fixed-prefix consistency, task quality and serving separately.'
    : '写明模型修订、同框架同版本的原生基线、共用输入和预设阈值。分别复核生成行为、固定前缀一致性、任务质量和服务功能。';
  if (kind === 'backend_adapt') return english
    ? 'Specify one backend, a minimal reproducer, expected output and regression cases. Confirm scope before changing code.'
    : '写明单个目标后端、最小复现步骤、预期输出和回归用例。先确认改动范围，再定位问题和修改代码。';
  return english
    ? 'Specify the target upstream version, compatibility constraints and regression cases. Obtain approval before testing newly supported models.'
    : '写明目标上游版本、需要保留的兼容行为和回归用例。测试新增模型前，先列出模型和用例并等待人工确认。';
}

// Both offline plugins use this reference plan when no dashboard plan is supplied.
// The contract test checks these labels against workflow_runs.PLANS.
const creationPlans = {
  "version_upgrade": ["环境准备", "版本基线", "差异分析", "兼容适配", "回归验收", "新版本支持模型测试", "PR 与 CI 核查"],
  "backend_adapt": ["环境准备", "范围确认", "复现定位", "后端适配", "定向验收", "PR 与 CI 核查"],
  "precision_check": ["环境准备", "验收范围与阈值", "基线与输入核对", "生成行为比对", "固定前缀数值比对", "任务质量评估", "服务功能验证", "精度对齐报告"]
};
const englishPlans = {
  version_upgrade: ['Environment', 'Baseline', 'Analyze changes', 'Compatibility', 'Regression', 'New model tests', 'PR and CI review'],
  backend_adapt: ['Environment', 'Confirm scope', 'Reproduce', 'Adapt backend', 'Targeted tests', 'PR and CI review'],
  precision_check: ['Environment', 'Scope and tolerances', 'Reference and inputs', 'Generation', 'Fixed-prefix comparison', 'Task quality', 'Serving', 'Precision report'],
};
export function creationSpec(kind, project, english = false) {
  const precision = kind === 'precision_check', upgrade = kind === 'version_upgrade';
  const engine = String(typeof project.engine === 'string' ? project.engine : project.id || '').toLowerCase();
  const known = ['vllm', 'sglang'].includes(engine);
  const pick = (zh, en) => english ? en : zh;
  return {
    skill: precision ? 'infer-precision-check' : known ? 'infer-' + engine + (upgrade ? '-plugin-upgrade' : '-hw-adapt') : '',
    steps: (english ? englishPlans : creationPlans)[kind],
    branch: upgrade ? pick('升级分支', 'Upgrade branch') : precision ? pick('待测分支', 'Candidate branch') : pick('适配分支', 'Adaptation branch'),
    version: upgrade ? pick('目标上游版本', 'Target upstream version') : pick('对照上游版本', 'Reference version'),
    gate: upgrade ? pick('测试新增模型前，先确认模型清单、设备和用例。', 'Approve models, hardware and cases before testing new models.')
      : precision ? pick('逐项复核四项证据，最终报告需人工复核。', 'Review all four evidence groups and sign off the report.')
      : pick('先确认目标后端和改动范围，再进行适配。', 'Confirm the backend and scope before adapting.'),
    guide: workflowGuide(kind, english),
  };
}

export function precisionFields(english = false) {
  return english ? [
    ['model', 'Model and revision', 'Model ID and revision'],
    ['baseline', 'Vanilla reference', 'Same framework and version'],
    ['cases', 'Test cases', 'Dataset, inputs and sampling'],
    ['threshold', 'Acceptance thresholds', 'Metrics and tolerances'],
  ] : [
    ['model', '模型与修订', '模型名称、权重版本'],
    ['baseline', '原生基线', '同一框架、同一版本的原生实现'],
    ['cases', '测试用例', '数据集、输入与采样设置'],
    ['threshold', '验收阈值', '指标、容差与通过标准'],
  ];
}

// Keep scope fields out of GET previews. Append once to the submitted text,
// including when the user edited a complete dashboard prompt.
export function workflowGoal(kind, text, values = {}) {
  if (kind !== 'precision_check') return text.trim();
  const extra = precisionFields().flatMap(([id, label]) =>
    values[id]?.trim() ? [label + '：' + values[id].trim()] : []);
  return [text.trim(), ...extra].filter(Boolean).join('\n');
}

// Accept React.createElement in both React hosts and a text-only DOM factory
// in the offline Codex page. No markup is parsed from dashboard values.
export function workflowPlan(h, spec, { backend, machine, executor, english = false }) {
  const pick = (zh, en) => english ? en : zh;
  return h('aside', { className: 'nwf-plan' },
    h('h3', null, pick('执行计划', 'Execution plan'),
      h('span', null, spec.steps.length + pick(' 步', ' steps'))),
    spec.skill && h('code', null, spec.skill),
    h('ol', null, ...spec.steps.map((label, i) =>
      h('li', { key: i }, h('span', null, i + 1), label))),
    h('div', { className: 'nwf-gate' }, h('strong', null, pick('人工确认', 'Human review')), spec.gate),
    h('div', { className: 'nwf-target' },
      h('strong', null, executor + ' · ' + (backend || pick('待选后端', 'Select backend'))),
      machine || pick('未指定机器', 'No machine selected')));
}
