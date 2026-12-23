const phases = [['preflight','版本与环境预检'],['cuda_adapt','CUDA 公共适配'],['cuda_test','CUDA 基线验收'],['backend','其他平台并行'],['gate','最终门禁']];
  function statusOf(node) { return typeof node === 'string' ? node : node?.status || node?.state || 'pending'; }
  export function flowStates(data) {
    const stages = data.stages || data.phases || {};
    const lanes = Object.values(data.platforms || {});
    const cuda = lanes.find(x => x.kind === 'cuda');
    const others = lanes.filter(x => x.kind !== 'cuda');
    const cudaAttempt = cuda?.attempts?.at(-1);
    const adapt = cudaAttempt?.commands?.find(x => x.label === 'adapt');
    const cudaTests = Object.values(cudaAttempt?.tests || {});
    const inferred = {
      preflight: data.status === 'idle' ? 'pending' : data.status === 'blocked' && !cudaAttempt ? 'blocked' : 'passed',
      cuda_adapt: adapt?.status || (data.phase === 'cuda_adapt' ? 'running' : 'pending'),
      cuda_test: cuda?.status === 'passed' ? 'passed' : cudaTests.some(x => x.status === 'failed') ? 'failed' : data.phase === 'cuda_test' ? 'running' : 'pending',
      backend: others.length === 0 ? (cuda?.status === 'passed' ? 'passed' : 'pending') : others.every(x => x.status === 'passed') ? 'passed' : others.some(x => x.status === 'failed') ? 'failed' : data.phase === 'backend_adapt_test' ? 'running' : 'pending',
      gate: data.status === 'passed' ? 'passed' : data.status === 'ready_for_integration' ? 'ready_for_integration' : data.status === 'failed' ? 'failed' : 'pending'
    };
    if (data.status === 'simulated') for (const key of phases.map(x => x[0])) inferred[key] = 'simulated';
    return phases.map(([key,label])=>[label,statusOf(stages[key] || inferred[key])]);
}
