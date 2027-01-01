const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const root=path.join(__dirname,'..','integrations/dsh-plugin');
const host=fs.readFileSync(path.join(root,'index.js'),'utf8');
const client=fs.readFileSync(path.join(root,'client.js'),'utf8');

test('FlagScale management proxy scopes metadata and permits only reversible actions', async () => {
  const vm = require('node:vm')
  const block = host.slice(host.indexOf("if (action === 'flagscale-sessions'"),
    host.indexOf("if (req.method === 'GET' && action === 'workflow-runs'"))
  const id = 'a'.repeat(32), requests = []
  const handle = vm.runInNewContext('(async (req,res) => {' + block + '})', {
    action: 'flagscale-sessions', current: true, config: { port: 8766 },
    url: new URL('http://localhost/?project=demo'), scalar: value => value, redactText: value => value,
    readBody: req => JSON.stringify(req.body), sendJson: (res, status, data) => Object.assign(res, { status, data }),
    callUpstream(port, method, path, body) {
      requests.push({ path, body })
      return { status: 200, text: JSON.stringify({ sessions: [
        { id, project_id: 'demo', archived: true, can_delete: true, messages: ['secret'], worktree: 'private' },
        { id, project_id: 'other' },
      ] }) }
    },
  })
  const list = {}
  await handle({ method: 'GET' }, list)
  assert.equal(list.data.sessions.length, 1)
  assert.equal(list.data.sessions[0].archived, true)
  assert.equal(Object.hasOwn(list.data.sessions[0], 'canDelete'), false)
  assert.doesNotMatch(JSON.stringify(list.data), /secret|private/)
  for (const op of ['archive', 'restore', 'rename', 'delete', 'message']) {
    const reply = {}
    await handle({ method: 'POST', body: { op, id, title: 'Review', start: true } }, reply)
    assert.equal(reply.status, ['delete', 'message'].includes(op) ? 400 : 200)
  }
  assert.equal(requests.length, 4)
  assert.equal(requests[1].path, '/api/flagscale-sessions/' + id + '/archive?project=demo')
  assert.equal(requests[1].body, '{}')
  assert.equal(requests[3].body, '{"title":"Review"}')
})

test('workflow projection keeps only this project and no raw diagnostics even for full reads', () => {
  const vm = require('node:vm')
  const source = host.slice(host.indexOf('function workflowRows'), host.indexOf('function summarizeUpstream'))
  const rows = vm.runInNewContext(source + '\nworkflowRows', { redactText: s => s })
  const data = rows({runs: [
    { project_id: 'other', run_id: 'unrelated' },
    { project_id: 'demo', run_id: 42, status: 'running', phase: 'backend',
      target_vllm_ref: 'v1.2.3', plugin_base_sha: '1234567890abcdef', error: 'private',
      platforms: { gpu: { status: 'passed', log_file: '/private', attempts: [{error:'private'}] } } },
  ]}, 'demo')
  assert.deepEqual(JSON.parse(JSON.stringify(data)), [{ checkpoint_review_enabled: false,
    id: '42', status: 'running', phase: 'backend', step_progress: null, target: 'v1.2.3', base: '1234567890',
    platforms: [{ name: 'gpu', status: 'passed', cuda: false }],
  }])
  const run = { project_id: 'demo', executor: 'harness', steps: ['准备', '验收'],
    step_progress: { current: 2, total: 2, label: '验收', extra: 'private' } }
  assert.deepEqual(JSON.parse(JSON.stringify(rows({runs: [run]}, 'demo')[0].step_progress)),
    { current: 2, total: 2, label: '验收' })
  run.step_progress.label = 'untrusted'
  assert.equal(rows({runs: [run]}, 'demo')[0].step_progress, null)
  const c = { step: 1, attempt: 1, label: '准备', at: '2026-01-01T00:00:00+00:00',
    status: 'reported', source: 'agent', summary: 'baseline prepared', evidence: 'CI job 45' }
  const auto = { ...c, source: 'auto', status: 'verified', reason: 'matched job result' }
  run.checkpoints = [{ ...c, log_file: '/internal', reason: 'untrusted' }, { ...c, status: 'verified' },
    { ...auto, status: 'passed' }, { ...auto, raw_result: 'private', review_method: 'private' },
    { ...auto, review_method: 'ai', prompt: 'private' },
    { ...c, status: 'failed', source: 'operator', review_method: 'ai' }]
  assert.deepEqual(JSON.parse(JSON.stringify(rows({runs: [run]}, 'demo')[0].checkpoints)),
    [c, auto, { ...auto, review_method: 'ai' }, { ...c, status: 'failed', source: 'operator' }])
  run.checkpoint_gate = { step: 1, label: '准备', status: 'reported', blocked: true, extra: 'private' }
  run.stale_checkpoint_steps = [2, 3, 0, 'private']
  const projected = JSON.parse(JSON.stringify(rows({runs: [run]}, 'demo')[0]))
  assert.deepEqual(projected.checkpoint_gate, { step: 1, label: '准备', status: 'reported', blocked: true })
  assert.deepEqual(projected.stale_checkpoint_steps, [2])
  const flag = JSON.parse(JSON.stringify(rows({runs: [{ ...run, executor: 'flagscale' }]}, 'demo')[0]))
  assert.deepEqual(flag.checkpoint_gate, projected.checkpoint_gate)
  assert.deepEqual(flag.checkpoints, projected.checkpoints)
  assert.doesNotMatch(JSON.stringify(flag), /private|untrusted/)
  run.checkpoint_gate.label = 'private'
  assert.equal(rows({runs: [run]}, 'demo')[0].checkpoint_gate, null)
  for (const retry_step of [0, 3, '1', 1.5, true, null]) {
    run.retry_step = retry_step
    assert.equal('retry_step' in rows({runs: [run]}, 'demo')[0], false)
  }
  run.retry_step = 2
  assert.equal(rows({runs: [run]}, 'demo')[0].retry_step, 2)
  assert.equal('retry_step' in rows({runs: [{ ...run, executor: 'flagscale' }]}, 'demo')[0], false)
  assert.equal(host.slice(host.indexOf('const READ_PATHS'),host.indexOf('const TRANSCRIPT_PATH')).includes('/api/workflow-runs'), false)
})

test('only read-only dashboard endpoints are proxied',()=>{
  const block=host.slice(host.indexOf('const READ_PATHS'),host.indexOf('const TRANSCRIPT_PATH'));
  const allowed=[...block.matchAll(/'(\/api\/[a-z0-9/-]+)'/g)].map(m=>m[1]);
  assert(allowed.includes('/api/projects-status'));
  assert(allowed.includes('/api/adaptation-tasks'));
  // These carry SSH aliases, identity-file paths, machine profiles, worktrees
  // and credential locations, and the upstream has no redaction toggle.
  for(const denied of ['/api/codex-sessions','/api/status','/api/jumpserver','/api/access-shares','/api/agent-settings','/api/logs'])
    assert.equal(allowed.includes(denied),false,denied+' must not be proxied');
});

test('the agent tool cannot create tasks or reach credentials',()=>{
  const block=host.slice(host.indexOf("name: 'fl_upgrade_dashboard'"));
  const actions=[...block.slice(0,block.indexOf('handler')).matchAll(/'(status|start|stop|read|deploy|task-message|adopt-workspace)'/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(actions)].sort(),['read','start','status','stop']);
});

test('step reports can identify only their calling agent and cannot cross the client proxy', async () => {
  const vm = require('node:vm')
  const source = host.slice(host.indexOf('  const disposeTool ='), host.indexOf('  ctx.effect(() => disposeTool)'))
  const requests = []
  const tool = vm.runInNewContext(source + '\ndisposeTool', {
    ctx: { tools: { register: tool => tool } }, current: true, config: { port: 1234 }, SLOW_UPSTREAM_TIMEOUT_MS: 90_000,
    redactText: (s, cap) => s.slice(0, cap),
    callUpstream: (...args) => { requests.push(args); return { status: 200, text: JSON.stringify({ ok: true,
      verification: { source: 'auto', review_method: 'ai', status: 'reported', reason: 'not enough evidence', raw: 'private' } }) } },
  })
  const args = { action: 'report_step', step: 2, project: 'demo', session: 'forged', run_id: 'wrong' }
  assert.ok((await tool.execute(args, {})).error)
  assert.equal(requests.length, 0)
  assert.equal((await tool.execute(args, { agent: { id: 'real' } })).ok, true)
  const [[port, method, url, body]] = requests
  assert.equal(port, 1234)
  assert.equal(requests[0][4], undefined)
  assert.equal(method, 'POST')
  assert.equal(url, '/api/workflow-control?project=demo')
  assert.deepEqual(JSON.parse(body), { op: 'report_step', session: 'real', step: 2 })
  const proxy = host.slice(host.indexOf("if (req.method === 'POST' && action === 'workflow-control')"),
    host.indexOf("if (action === 'flagscale-sessions'"))
  assert.doesNotMatch(proxy, /report_step|report_checkpoint|checkpoint-review/)
  const checkpoint = { ...args, action: 'report_checkpoint', attempt: 1, evidence: 'CI job 45',
    summary: 'baseline prepared', status: 'verified', source: 'operator', review_method: 'ai' }
  assert.ok((await tool.execute({ ...checkpoint, evidence: '' }, { agent: { id: 'real' } })).error)
  assert.deepEqual(JSON.parse(JSON.stringify(await tool.execute(checkpoint, { agent: { id: 'real' } }))),
    { ok: true, verification: { source: 'auto', review_method: 'ai', status: 'reported', reason: 'not enough evidence' } })
  assert.deepEqual(JSON.parse(requests[1][3]), { op: 'report_checkpoint', session: 'real', step: 2,
    attempt: 1, evidence: 'CI job 45', summary: 'baseline prepared' })
  assert.equal(requests[1][4], 90_000)
})

test('a task is driven only when upstream says every gate is clear',()=>{
  const block=host.slice(host.indexOf("if (action === 'task-message')"),host.indexOf("if (action === 'refresh')"));
  // The route resolves the task upstream; a stale panel must not drive a task
  // that upstream would refuse, and each refusal has its own reason.
  assert(block.includes('await listTasks(projectId)'),'resolves the task upstream');
  assert(/\/\^\[0-9a-f\]\{32\}\$\//.test(block),'rejects a non-session id');
  assert(block.includes("task_policy?.mode === 'monitor'"),'honours monitor-only backends');
  assert(block.includes("execution_owner === 'codex_desktop'"),'honours a desktop handoff');
  assert(block.includes('task.controllable !== true'),'honours the controllable flag');
  // Upstream reads only `text` and caps it at 12000 characters.
  assert(block.includes('JSON.stringify({ text: message })'),'sends the field upstream reads');
  assert(block.includes('12_000'),'matches the upstream length cap');
  // `thread_id` is the agent CLI thread UUID (36 chars) and is valid in no
  // dashboard URL, so the upstream path must be built from the task id.
  assert(/codex-sessions\/\$\{taskId\}\/message/.test(block),'addresses the session by task id');
  assert.equal(/\$\{[^}]*thread_id[^}]*\}/.test(block),false,'must not address by thread id');
});

test('workspace adoption never takes a path from the request',()=>{
  const block=host.slice(host.indexOf("if (action === 'adopt-workspace')"),host.indexOf("if (action === 'start')"));
  assert(block.includes('await listTasks(projectId)'),'resolves the task upstream');
  assert(block.includes('task.worktree'),'uses the path upstream reports');
  // Accepting a path from the body would turn this into a way to register an
  // arbitrary directory through the browser.
  assert.equal(/parsed\??\.(worktree|path|dir)/.test(block),false,'must not read a path from the body');
  // Registration only: creating or pruning a worktree belongs to the dashboard.
  for(const verb of ['rmdir','unlink','rename','mkdir','worktree add','worktree remove'])
    assert.equal(block.includes(verb),false,'must not '+verb);
});

test('the panel never renders an upstream field that carries machine identity',()=>{
  for(const field of ['ssh_alias','ssh_connection','identity_file','remote_workspace','rollout_path','model_paths','jumpserver_asset_id','reported_provenance'])
    assert.equal(client.includes(field),false,'client must not render '+field);
  // `worktree` reaches the Host, which resolves it, but never the browser:
  // the word may appear in UI copy and comments, a field read may not.
  assert.equal(/\.worktree\b|\[['"]worktree['"]\]/.test(client),false,'client must not read a worktree path');
  assert(host.includes('task.worktree'),'the Host still resolves it');
  // The summarizer decides what leaves the dashboard process, so the panel
  // cannot receive a field the projection never emits.
  const summary=host.slice(host.indexOf('title: taskLabel(task)'),host.indexOf('pending_count:'));
  assert.equal(/worktree|ssh_|remote_workspace|rollout_path/.test(summary),false,'projection must not emit machine identity');
});

test('setup counts as finished only when nothing is left to type',async()=>{
  // The panel hides the setup entry on `complete`, so this decides whether a
  // step can still be reached. The live machine can only ever show the
  // all-done state, which is the one branch that hides the entry.
  const vm=require('node:vm');
  const a=host.indexOf('  async function setupState(');
  const b=host.indexOf('\n  }',a)+4;
  assert(a>0&&b>a,'cannot locate setupState');
  const body=host.slice(a,b);
  const run=(preflight,credentials)=>{
    const context={
      deployPreflight:()=>preflight,
      credentialState:async()=>{if(credentials==='throw')throw new Error('dashboard down');return credentials;},
    };
    vm.createContext(context);
    vm.runInContext(body+'\nthis.go=setupState;',context);
    return context.go(null);
  };
  const ready={ready:true,checks:[{id:'repo',ok:true},{id:'configure-script',ok:true},{id:'configured',ok:true}],projects:[{id:'vllm'}]};
  const unready={ready:false,checks:[{id:'repo',ok:false},{id:'configure-script',ok:false},{id:'configured',ok:false}],projects:[{id:'vllm'}]};
  const done={claude:{available:true,configured:true},machineSource:'jumpserver',jumpserver:{enabled:true,authenticated:true}};

  // Objects built inside the VM have that realm's prototype, so `strict`
  // deep equality rejects them; compare the fields instead.
  const shape=async(...args)=>{const r=await run(...args);return {complete:r.complete,outstanding:[...r.outstanding]};};

  assert.deepEqual(await shape(ready,done),{complete:true,outstanding:[]});
  assert.deepEqual((await shape(unready,done)).outstanding,['repo','configure-script','configured']);

  // A running dashboard with no agent key cannot start a task, so it is not
  // finished — this is the case that made credentials part of the decision.
  assert.deepEqual((await shape(ready,{...done,claude:{available:true,configured:false}})).outstanding,['claude-key']);
  assert.deepEqual((await shape(ready,{...done,jumpserver:{enabled:true,authenticated:false}})).outstanding,['jumpserver-password']);

  // Typing a key does not install a missing interpreter package, so an
  // unavailable agent must not keep the entry alive forever.
  assert.equal((await run(ready,{...done,claude:{available:false,configured:false}})).complete,true);
  // SSH-sourced machines never need a bastion login.
  assert.equal((await run(ready,{...done,machineSource:'ssh',jumpserver:{enabled:true,authenticated:false}})).complete,true);
  // Credential readiness needs the dashboard; if it cannot be asked, the
  // deployment checks alone decide rather than reporting a false need.
  assert.equal((await run(ready,'throw')).complete,true);
});

test('a finished setup is still reachable',()=>{
  // Setup remains in the global navigation after initial configuration.
  assert(client.includes("['deploy', setup?.complete ? t.deployRailDone : t.deployTitle]"));
  assert(client.includes("onDone: () => load(true)"), 'explicit completion triggers navigation');
  // Anchor on the updater itself. `} catch (failure)` occurs earlier in the
  // file, so slicing to it scanned a region that does not contain this logic
  // and the assertion passed on the wrong text.
  const open=client.indexOf('setSelected(current => {');
  assert(open>0,'cannot locate the selection updater');
  const sel=client.slice(open,client.indexOf('\n          })',open));
  // Checking that both strings merely appear somewhere in this region is too
  // weak: `if (current === 'deploy') return current` satisfies it while
  // stranding the user. The escape has to be inside the deploy branch.
  const branch=sel.slice(sel.indexOf("if (current === 'deploy')"));
  assert(branch,'the finished setup view is special-cased');
  assert.equal(/^if \(current === 'deploy'\) return current/.test(branch),false,
    'a finished setup view must not keep the selection');
  assert(branch.slice(0,240).includes('if (!finished || !outstanding?.complete) return current'),
    'a background poll must leave the maintenance view open');
});
