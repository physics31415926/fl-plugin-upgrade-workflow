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
