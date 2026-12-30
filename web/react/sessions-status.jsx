import React from 'react';
const S_NAME = {
  accepted: '已接收',
  disconnected: '未连接',
  missing: '会话不可用',
  waiting_approval: '待人工确认',
  interrupted: '已中断',
  idle: '空闲',
  pending: '等待中',
  preparing: '准备中',
  queued: '排队中',
  running: '运行中',
  passed: '已通过',
  completed: '已完成',
  failed: '失败',
  blocked: '阻塞',
  paused: '已暂停',
  pausing: '暂停中',
  cancelling: '取消中',
  cancelled: '已取消',
  simulated: '模拟运行',
  skipped: '已跳过',
  ready_for_integration: '待汇合验收',
  error: '错误',
  unknown: '未知',
};
const S_PILL = {
  running: 'running',
  preparing: 'running',
  pausing: 'running',
  starting: 'running',
  passed: 'passed',
  completed: 'passed',
  failed: 'failed',
  blocked: 'failed',
  cancelled: 'failed',
  error: 'failed',
  interrupted: 'failed',
  disconnected: 'failed',
  paused: 'waiting',
  pending: 'waiting',
  queued: 'waiting',
  waiting_input: 'waiting',
  waiting_approval: 'waiting',
  ready_for_integration: 'waiting',
};
function sName(s) {
  return S_NAME[s] || s || '未知';
}
const PHASE_LABEL = {
  preflight: '预检',
  cuda_adapt: 'CUDA 适配',
  cuda_test: 'CUDA 验收',
  backend: 'Backend 并行',
  gate: '最终门禁',
};

function inferPhase(run) {
  const plat = run.platforms || {};
  const names = Object.keys(plat);
  const cudaKey = names.find((n) => (plat[n].kind || '').startsWith('cuda') || n === 'cuda');
  if (!cudaKey) return run.phase || 'preflight';
  const cs = plat[cudaKey].status;
  if (!cs || cs === 'idle' || cs === 'pending') return 'preflight';
  if (['running', 'preparing', 'pausing'].includes(cs)) return 'cuda_adapt';
  if (cs === 'passed') {
    const others = names.filter((n) => n !== cudaKey);
    if (!others.length) return 'gate';
    return others.every((n) => ['passed', 'failed', 'cancelled', 'skipped'].includes(plat[n].status))
      ? 'gate'
      : 'backend';
  }
  return run.phase || 'preflight';
}
export function reportedStep(run) {
  const p = run.step_progress;
  if (run.status !== 'running' || !Array.isArray(run.steps) || !p ||
      !Number.isInteger(p.current) || p.total !== run.steps.length ||
      p.current < 1 || p.current > p.total || typeof p.label !== 'string' ||
      !p.label || p.label !== run.steps[p.current - 1]) return null;
  return p;
}
export function stepCaption(run) {
  if (!run.executor || run.status !== 'running') return '';
  const p = reportedStep(run);
  return p ? `第 ${p.current} 步 / 共 ${p.total} 步 · ${p.label}` : '运行中 · 尚未上报当前步骤';
}
export const checkpointNames = { reported: '已上报，待核验', verified: '核验通过', failed: '核验失败' };
export function checkpointLabel(c) {
  if (c?.source === 'auto' && c.status === 'reported') {
    if (c.record_only) return '已记录，待汇总';
    if (c.config_missing) return '缺项目配置，未阻塞';
  }
  return checkpointNames[c?.status];
}
export const staleCheckpoint = (run, step) => Array.isArray(run.stale_checkpoint_steps) && run.stale_checkpoint_steps.includes(step);
export function checkpoints(run) {
  return Array.isArray(run.checkpoints) ? run.checkpoints.filter(c => c &&
    Number.isSafeInteger(c.step) && c.step > 0 && typeof c.label === 'string' && c.label === run.steps?.[c.step - 1] &&
    Number.isSafeInteger(c.attempt) && c.attempt > 0 && Object.hasOwn(checkpointNames, c.status)) : [];
}
function stepChips(run, groups) {
  if (run.executor || run.steps?.length) {
    const current = reportedStep(run)?.current;
    return (run.steps || []).map((label, i) => {
      const c = groups.get(i + 1)?.at(-1);
      if (staleCheckpoint(run, i + 1)) return { label, caption: '需重新上报', cls: 'review' };
      return { label, caption: c && checkpointLabel(c), cls: c ?
        { verified: 'done', failed: 'fail', reported: 'review' }[c.status] :
        i + 1 === current ? 'active' :
          label === '新版本支持模型测试' && run.status === 'waiting_approval' ? 'review' : 'skip' };
    });
  }
  const plat = run.platforms || {};
  const names = Object.keys(plat);
  const cudaKey = names.find((n) => (plat[n].kind || '').startsWith('cuda') || n === 'cuda');
  const st = run.status || 'idle';
  const cs = cudaKey ? plat[cudaKey].status || 'idle' : 'idle';
  const others = names.filter((n) => n !== cudaKey);
  const phase = run.phase || inferPhase(run);

  const done = (s) => ['passed', 'completed'].includes(s);
  const fail = (s) => ['failed', 'blocked', 'cancelled', 'error'].includes(s);
  const active = (s) => ['running', 'preparing', 'pausing'].includes(s);

  const otherAll = others.length > 0 && others.every((n) => done(plat[n].status));
  const otherFail = others.some((n) => fail(plat[n].status));
  const otherRun = others.some((n) => active(plat[n].status));

  const pastPreflight = phase !== 'preflight' || done(st) || fail(st);
  const pastCudaAdapt = done(cs) || (pastPreflight && phase !== 'cuda_adapt');
  const pastCudaTest = pastCudaAdapt && phase !== 'cuda_test';

  return [
    {
      label: '预检',
      cls:
        fail(st) && phase === 'preflight'
          ? 'fail'
          : pastPreflight
            ? 'done'
            : active(st) && phase === 'preflight'
              ? 'active'
              : 'skip',
    },
    {
      label: 'CUDA适配',
      cls:
        fail(cs) && phase === 'cuda_adapt'
          ? 'fail'
          : done(cs) || pastCudaAdapt
            ? 'done'
            : active(cs) && phase === 'cuda_adapt'
              ? 'active'
              : 'skip',
    },
    {
      label: 'CUDA验收',
      cls:
        fail(cs) && phase === 'cuda_test'
          ? 'fail'
          : pastCudaTest && done(cs)
            ? 'done'
            : active(cs) && phase === 'cuda_test'
              ? 'active'
              : 'skip',
    },
    {
      label: 'Backend',
      cls: otherFail ? 'fail' : otherAll ? 'done' : otherRun || phase === 'backend' ? 'active' : 'skip',
    },
    {
      label: '最终门禁',
      cls:
        fail(st) && phase === 'gate'
          ? 'fail'
          : done(st)
            ? 'done'
            : st === 'ready_for_integration' || phase === 'gate'
              ? 'active'
              : 'skip',
    },
  ];
}
export const workflowTypes = { version_upgrade: '版本升级', backend_adapt: '单后端适配', precision_check: '精度对齐' };
function wfType(run) {
  return Object.hasOwn(workflowTypes, run.kind) ? workflowTypes[run.kind] : '版本升级';
}

export { stepChips, wfType, inferPhase, PHASE_LABEL, sName };
export function Pill({ status, archived }) {
  return (
    <span className={'pill ' + (S_PILL[status] || 'idle')}>
      {archived
        ? '已归档'
        : { waiting_input: '等待输入', prepared: '已准备', interrupting: '正在停止' }[status] ||
          sName(status)}
    </span>
  );
}
