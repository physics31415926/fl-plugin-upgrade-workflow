export function stepChips(state) {
    const lanes = Object.values(state.platforms || {});
    const cuda = lanes.find(x => x.kind === 'cuda');
    const others = lanes.filter(x => x.kind !== 'cuda');
    const attempt = cuda && cuda.attempts && cuda.attempts[cuda.attempts.length-1];
    const adapt = attempt && attempt.commands && attempt.commands.find(x => x.label === 'adapt');
    const tests = attempt ? Object.values(attempt.tests || {}) : [];
    const backendPassed = others.length && others.every(x => x.status === 'passed');
    const rows = [
      ['预检', state.status === 'idle' ? 'pending' : 'passed'],
      ['CUDA 适配', (adapt && adapt.status) || (state.phase === 'cuda_adapt' ? 'running' : 'pending')],
      ['CUDA 验收', cuda && cuda.status === 'passed' ? 'passed' : tests.some(x => x.status === 'failed') ? 'failed' : (state.phase === 'cuda_test' ? 'running' : 'pending')],
      ['Backend 并行', others.length ? (backendPassed ? 'passed' : others.some(x => x.status === 'failed') ? 'failed' : (state.phase === 'backend_adapt_test' ? 'running' : 'pending')) : 'pending'],
      ['最终门禁', state.status === 'passed' ? 'passed' : state.status === 'ready_for_integration' ? 'ready_for_integration' : state.status === 'failed' ? 'failed' : 'pending']
    ];
    return rows;
  }
