// Render the new components to a static tree and assert on what they show.
// Verifies branch logic without a browser: components receive their data as
// props and useEffect is a no-op, so no request is ever issued.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const src = fs.readFileSync(path.join(__dirname, '..', 'integrations/dsh-plugin/client.js'), 'utf8')

/** A React stand-in: records the tree instead of rendering it. */
function createElement(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  }
}
let hookValues = []
let hookIndex = 0
const React = {
  createElement,
  Fragment: 'Fragment',
  // Hooks return the seeded value and ignore updates: each render is one
  // deterministic pass over one state, which is what the assertions describe.
  useState(initial) {
    const i = hookIndex++
    if (!(i in hookValues)) hookValues[i] = typeof initial === 'function' ? initial() : initial
    return [hookValues[i], value => { hookValues[i] = typeof value === 'function' ? value(hookValues[i]) : value }]
  },
  useEffect() { /* an effect would fetch; the tests supply data directly */ },
  useRef(value) { return { current: value } },
  useCallback(fn) { return fn },
  useContext() { return { get: () => undefined, on: () => () => {}, effect: () => {} } },
  createContext() { return { Provider: 'Provider' } },
}

const sandbox = {
  console,
  crypto: require('node:crypto').webcrypto,
  TextEncoder,
  window: {
    __ModuleLoader__: {
      load({ factory }) {
        factory(name => {
          if (name === 'react') return React
          throw new Error('unexpected require: ' + name)
        })
      },
    },
  },
  fetch: () => { throw new Error('a render test must not fetch') },
  document: { hidden: false },
  setTimeout, clearTimeout, setInterval, clearInterval,
  URLSearchParams, encodeURIComponent, JSON, Boolean, String, Number,
  Object, Array, Math, Date, Set, Map, RegExp, isNaN, parseInt, parseFloat, Promise, Error,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(src, sandbox)
const probe = sandbox.__probe
if (!probe) throw new Error('no probe seam in client.js')

/** Flatten a tree to text, the way a reader would see it. */
function text(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join(' ')
  return [node.props && node.props.children, node.children].flat(Infinity).map(text).join(' ')
}
/** Every class name appearing anywhere in the tree. */
function classes(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach(n => classes(n, out)); return out }
  const c = node.props && node.props.className
  if (typeof c === 'string') c.split(/\s+/).forEach(x => x && out.add(x))
  ;[node.props && node.props.children, node.children].flat(Infinity).forEach(n => classes(n, out))
  return out
}
/** Collect nodes by element type. */
function find(node, type, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach(n => find(n, type, out)); return out }
  if (node.type === type) out.push(node)
  ;[node.props && node.props.children, node.children].flat(Infinity).forEach(n => find(n, type, out))
  return out
}
function render(Component, props, state) {
  hookValues = state ? state.slice() : []
  hookIndex = 0
  return Component(props)
}

const t = probe.dictFor('en')
test('dev-branch confirmation hands only a verified partial result to a recoverable project session', async mt => {
  const source = '1.2.3-dev', target = '1.3.0-dev', sha = 'a'.repeat(40)
  const recovery = { kind: 'forward-sync-setup', repo: 'example/project', source, target, source_sha: sha,
    setup_branch: `codex/forward-sync-setup-${target}`, reason: 'upstream rejected script' }
  const props = { project: { id: 'sample' }, branch: source, t, onCreated: () => {} }
  const calls = [], created = [], prompts = [], opened = []
  let body = { steps: ['branch-created'], warnings: [], recovery }, accept = false
  mt.mock.method(sandbox, 'fetch', async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)])
    return { ok: true, text: async () => JSON.stringify(url.endsWith('adopt-repo') ? { ok: true, workspace: 'ws' } : body) }
  })
  const services = { sessions: { create: async o => { created.push(o); return o.sessionId },
    using: async (id, _, cb) => cb({ ready: { session: { rename: async () => ({ ok: true }),
      prompt: async (parts, mode, signal, requestId) => { prompts.push({ id, goal: parts[0].text, requestId }); return { ok: accept, value: { accepted: accept } } },
    } } }) }, uiWorkspace: { openSession: id => opened.push(id) } }
  mt.mock.method(React, 'useContext', () => ({ get: k => services[k] }))
  const confirm = (sync = true) => find(render(probe.DevBranchCard, props,
    [null, null, source, target, sync, false, 'create']), 'button').find(b => text(b).includes('Continue?')).props.onClick
  const click = confirm(); await Promise.all([click(), click()])
  assert.equal(calls.filter(e => e[0].endsWith('dev-branch-create')).length, 1)
  assert.equal(created.length, 1); assert.equal(created[0].workspaceId, 'ws')
  assert.equal(prompts.length, 1); assert.equal(prompts[0].id, created[0].sessionId)
  assert.match(prompts[0].goal, /PR base = 1\.2\.3-dev/); assert.match(prompts[0].goal, /Do not add a setup commit to 1\.3\.0-dev/)
  assert.ok(!prompts[0].goal.includes(recovery.reason))
  let tree = render(probe.DevBranchCard, props, hookValues)
  assert.match(text(tree), /Setup PR not confirmed/); assert.match(text(tree), /upstream rejected script/)
  assert.doesNotMatch(text(tree), /session accepted the task/)
  find(tree, 'button').find(b => text(b).includes(t.devOpen)).props.onClick(); assert.deepEqual(opened, [created[0].sessionId])
  accept = true; await find(tree, 'button').find(b => text(b).includes(t.devHandoff)).props.onClick()
  assert.equal(created.length, 1); assert.equal(prompts[1].requestId, prompts[0].requestId)
  tree = render(probe.DevBranchCard, props, hookValues); assert.match(text(tree), /session accepted the task/)
  body = { steps: ['branch-exists', 'setup-pr'], setup_pr: { number: 123, url: 'https://github.com/example/project/pull/123' }, recovery }
  await confirm()(); tree = render(probe.DevBranchCard, props, hookValues)
  assert.equal(find(tree,'a')[0].props.href, body.setup_pr.url); assert.match(text(tree), /PR #123 → 1\.2\.3-dev/)
  body = { recovery: { ...recovery, source_sha: 'unknown' } }; await confirm()()
  body = { recovery }; await confirm(false)()
  assert.equal(prompts.length, 2); assert.equal(created.length, 1)
})
function check(label, condition, detail) {
  test(label, () => assert.ok(condition, detail))
}

const MACHINE = {
  id: 'jms-a', label: 'host-alpha', backend: 'cuda', role: 'compute',
  usable: true, hasWorkspace: true, backendVerified: true, configError: null,
}
// GPU hosts as the device route reports them. Distinct from MACHINE above:
// that is the create-task machine profile, which carries configuration rather
// than live counters.
//
// Verdicts use the upstream vocabulary (free, partial, busy, residual,
// unknown, down); `accel` carries the per-metric card counts and the model
// name. Two backends, so the filter has something to separate.
const HOST = {
  id: 'jms-a', label: 'host-alpha', backend: 'cuda', verdict: 'free',
  stale: false, accel: { card_name: 'NVIDIA A100-SXM4-40GB', total: 8, free: 4, busy: 4, unknown: 0, residual: 0 },
}
const FLEET = [
  HOST,
  {
    id: 'jms-b', label: 'host-beta', backend: 'cuda', verdict: 'busy',
    stale: false, accel: { card_name: 'NVIDIA A100-SXM4-40GB', total: 8, free: 0, busy: 8, unknown: 0, residual: 0 },
  },
  {
    id: 'jms-c', label: 'host-gamma', backend: 'ascend', verdict: 'partial',
    stale: true, accel: { card_name: 'Ascend 910B', total: 16, free: 2, busy: 12, unknown: 2, residual: 0 },
  },
]
const OPTIONS = {
  available: true, defaultBranch: '0.4.0-dev', backends: ['cuda'],
  machines: [MACHINE], policies: {},
  providers: { codex: { available: true }, claude: { available: true }, flagscale: { available: true } },
  anyManualPossible: true,
}
const FORM = { profile: 'jms-a', branch: '0.4.0-dev', goal: '', provider: 'codex' }
// CreateTask hook order: open, options, form, busy, error, made, wsDraft, wsBusy, wsError.
const state = (over = {}) => [
  over.open !== undefined ? over.open : true,
  over.options !== undefined ? over.options : OPTIONS,
  over.form !== undefined ? over.form : FORM,
  over.busy || false,
  over.error !== undefined ? over.error : null,
  over.made !== undefined ? over.made : null,
  over.wsDraft || '',
  over.wsBusy || false,
  over.wsError !== undefined ? over.wsError : null,
]
const createTask = (over, tasks = []) => render(probe.CreateTask, { t, project: { id: 'vllm' },
  branches: ['0.4.0-dev', '0.5.0-dev', 'main'], tasks, onCreated() {} }, state(over))
const prepareButton = tree => find(tree, 'button').find(b => /Prepare task/.test(text(b)))

// --- CreateTask ---
{
  const tree = createTask({ open: false })
  check('collapsed by default shows one button', text(tree).includes('New task'))
  check('collapsed shows no form', !classes(tree).has('flup-select'))
}
{
  const tree = createTask()
  const body = text(tree)
  check('open form says it does not start the task', /does not start it/i.test(body))
  check('open form states the worktree and lease cost', /worktree/i.test(body) && /reserves this machine/i.test(body))
  const button = prepareButton(tree)
  check('prepare is enabled when nothing blocks', Boolean(button) && !button.props.disabled)
  const providers = find(tree, 'option').map(o => o.props.value)
  // flagscale is offered now that the dashboard reports it available.
  check('an available flagscale provider is offered', providers.includes('flagscale'), providers.join(','))
  // The branch is a dropdown of the tracked branches, not a free-text box.
  check('the branch is a dropdown', providers.includes('0.5.0-dev') && providers.includes('main'))
}
{
  // A provider the dashboard reports unavailable is not offered.
  const tree = createTask({ options: { ...OPTIONS, providers: { codex: { available: true }, claude: { available: false }, flagscale: { available: false } } } })
  const providers = find(tree, 'option').map(o => o.props.value)
  check('an unavailable provider is withheld', !providers.includes('claude') && !providers.includes('flagscale'), providers.join(','))
}
{
  // The live deployment: every profile lacks a remote working directory.
  const machine = { ...MACHINE, hasWorkspace: false }
  const tree = createTask({ options: { ...OPTIONS, machines: [machine], anyManualPossible: false } })
  const body = text(tree)
  check('no-workspace deployment is explained up front', /no machine profile/i.test(body))
  check('a machine without a workspace is explained', /no remote working directory recorded/i.test(body))
  // The fix is reachable in place: a field and a save button, not a dead end.
  check('a workspace field is offered inline', /Remote working directory/i.test(body))
  check('a save-workspace button is offered', find(tree, 'button').some(b => /Save workspace/.test(text(b))))
  check('prepare is disabled without a workspace', prepareButton(tree).props.disabled === true)
}
{
  // With a workspace draft started, saving is enabled only for an absolute path.
  const machine = { ...MACHINE, hasWorkspace: false }
  const rel = createTask({ options: { ...OPTIONS, machines: [machine], anyManualPossible: false }, wsDraft: 'workspace/adapt' })
  const relSave = find(rel, 'button').find(b => /Save workspace/.test(text(b)))
  check('a relative workspace path cannot be saved', relSave.props.disabled === true)
  const abs = createTask({ options: { ...OPTIONS, machines: [machine], anyManualPossible: false }, wsDraft: '/workspace/adapt' })
  const absSave = find(abs, 'button').find(b => /Save workspace/.test(text(b)))
  check('an absolute workspace path can be saved', absSave.props.disabled === false)
}
{
  // A monitor policy on the SAME branch must block.
  const policies = { cuda: { mode: 'monitor', branch: '0.4.0-dev', reason: 'PR exists', pr: 484, pr_url: 'https://example.invalid/pr/484' } }
  const tree = createTask({ options: { ...OPTIONS, policies } })
  check('monitor policy blocks and explains', /monitor-only/i.test(text(tree)))
  check('prepare is disabled under a monitor policy', prepareButton(tree).props.disabled === true)
  const link = find(tree, 'a')[0]
  check('the blocking PR is linked', Boolean(link) && link.props.href === 'https://example.invalid/pr/484')
  check('the PR link is safe', Boolean(link) && link.props.rel === 'noreferrer noopener' && link.props.target === '_blank')
}
{
  // The SAME policy on a DIFFERENT branch must not block.
  const policies = { cuda: { mode: 'monitor', branch: '0.5.0-dev', reason: 'PR exists', pr: 1, pr_url: null } }
  const tree = createTask({ options: { ...OPTIONS, policies } })
  check('a policy on another branch does not block', !prepareButton(tree).props.disabled)
}
{
  const takenPairs = [{ backend: 'cuda', branch: '0.4.0-dev' }]
  const tree = createTask({}, takenPairs)
  check('an existing pair blocks and explains', /already has a task on this branch/i.test(text(tree)))
  check('prepare is disabled for a taken pair', prepareButton(tree).props.disabled === true)
}
{
  const tree = createTask({ options: { ...OPTIONS, machines: [], anyManualPossible: false } })
  check('empty device cache is explained', text(tree).includes(t.noCachedMachines))
  check('a missing cached machine cannot be submitted', prepareButton(tree).props.disabled === true)
  const failed = createTask({ options: null, error: t.cacheReadFailed })
  check('a cache failure is not reported as empty', text(failed).includes(t.cacheReadFailed) && !text(failed).includes(t.noCachedMachines))
}
{
  const tree = createTask({ options: { ...OPTIONS, machines: [{ ...MACHINE, backendVerified: false }] } })
  check('an inferred backend is flagged', /inferred from its name/i.test(text(tree)))
}
{
  const tree = createTask({ form: { ...FORM, profile: '' } })
  check('prepare is disabled with no machine picked', prepareButton(tree).props.disabled === true)
}
{
  const tree = createTask({ made: 'abc' })
  check('a prepared task says it is not started', /not started/i.test(text(tree)))
}

// --- TaskTable ownership filter ---
const task = (id, over = {}) => ({
  id, title: 'T-' + id, branch: '0.4.0-dev', backend: 'cuda', status: 'completed',
  controllable: true, created_here: false, ...over,
})
// TaskTable takes the plain array; ProjectView unwraps the upstream envelope.
const table = (tasks, mineOnly) => render(probe.TaskTable, {
  tasks, t, onOpen() {}, branch: null, onBranch() {}, mineOnly, onMineOnly() {},
}, [])
{
  const tree = table([task('a'), task('b'), task('c', { created_here: true })], true)
  const body = text(tree)
  check('mine-only counts only created-here tasks', /created here \(1\)/.test(body), body.slice(0, 160))
  check('mine-only still offers the full list', /all in the dashboard \(3\)/.test(body))
  check('mine-only hides other tasks', !body.includes('T-a') && !body.includes('T-b'))
  check('mine-only shows its own task', body.includes('T-c'))
}
{
  const tree = table([task('a'), task('b')], true)
  check('empty mine-only explains the first-run state', /No tasks have been created from this panel/i.test(text(tree)))
}
{
  const body = text(table([task('a'), task('b')], false))
  check('all-scope shows dashboard tasks', body.includes('T-a') && body.includes('T-b'))
}

// --- CredentialView ---
// Hook order: state, draft, remember, busy, error, saved, replacing, restart.
const credState = (over = {}) => [
  over.state !== undefined ? over.state : null,
  over.draft || { claude: '', jumpserver: '', github: '' },
  over.remember || false,
  over.busy || '',
  over.error !== undefined ? over.error : null,
  over.saved || '',
  over.replacing || {},
  over.restart || false,
]
const cred = over => render(probe.CredentialView, { t, project: { id: 'vllm' } }, credState(over))
{
  const tree = cred({
    state: {
      codex: { available: true, configured: false, authenticated: true, error: null },
      claude: { available: true, configured: false, authenticated: false, error: null },
      flagscale: { available: false, configured: true, authenticated: false, error: 'missing package' },
      machineSource: 'jumpserver',
      jumpserver: { enabled: true, authenticated: false, passwordSaved: false, canRemember: true, assetCount: 0, error: null },
    },
  })
  const body = text(tree)
  check('the GitHub CLI alternative is still mentioned', /gh auth login/.test(body))
  // SSH key material stays refused, and the card says why rather than leaving
  // the user to wonder where to type it.
  check('ssh keys are explained as never entered', /never entered here/i.test(body))
  check('the missing dashboard auth is disclosed', /no authentication of its own/i.test(body))
  /*
   * The intro must not claim every secret goes to the dashboard's store. It
   * said exactly that until the GitHub token arrived, which the Harness stores
   * instead — a sentence that was true when written and silently became a
   * false security claim.
   */
  check('the intro does not promise one single store',
    !/Each value goes straight to the dashboard/i.test(body))
  check('the intro names the Harness store for the token',
    /Harness credential service/i.test(body))
  const inputs = find(tree, 'input').filter(i => i.props.type === 'password')
  check('exactly two secret fields are offered', inputs.length === 2, 'got ' + inputs.length)
  check('secret fields disable autofill', inputs.every(i => i.props.autoComplete === 'off'))
  check('secret fields are never pre-filled', inputs.every(i => i.props.value === ''))
  check('claude storage is described', /DPAPI/.test(body))
}
{
  // Everything collectable is in place: the card goes quiet, but replacing a
  // secret stays reachable. The earlier version offered no way back at all,
  // so a rotated key or a mistyped password meant editing files by hand.
  const ready = {
    codex: { available: true, configured: false, authenticated: true, error: null },
    claude: { available: true, configured: true, authenticated: false, error: null },
    flagscale: null,
    machineSource: 'jumpserver',
    jumpserver: { enabled: true, authenticated: true, passwordSaved: true, canRemember: true, assetCount: 57, error: null },
  }
  const tree = cred({ state: ready })
  const inputs = find(tree, 'input').filter(i => i.props.type === 'password')
  check('a configured credential hides its field by default', inputs.length === 0, 'got ' + inputs.length)
  const body = text(tree)
  check('a configured claude key is confirmed', /Claude key configured and accepted/.test(body))
  const labels = find(tree, 'button').map(b => text(b))
  check('each configured secret offers a replace control',
    labels.filter(l => /Replace/.test(l)).length === 2, 'got ' + JSON.stringify(labels))
  // The old copy told the user to go to the dashboard; that is no longer true.
  check('the card no longer redirects replacement to the dashboard',
    !/Replacing it is done in the dashboard/i.test(body))

  // Opening one replacement reveals exactly that field, not every field.
  const opened = cred({ state: ready, replacing: { claude: true } })
  const openedInputs = find(opened, 'input').filter(i => i.props.type === 'password')
  check('replacing reveals one field', openedInputs.length === 1, 'got ' + openedInputs.length)
  check('a revealed field starts empty', openedInputs.every(i => i.props.value === ''))
  check('replacing offers a way out', /Cancel/.test(text(opened)))
}
{
  // Stored but refused. This is the state the old card showed as done, hiding
  // the field exactly when retyping was the fix.
  const tree = cred({
    state: {
      codex: null,
      claude: { available: false, configured: true, authenticated: false, error: 'invalid x-api-key' },
      flagscale: null,
      machineSource: 'local',
      jumpserver: null,
    },
  })
  const inputs = find(tree, 'input').filter(i => i.props.type === 'password')
  check('a stored but rejected key still offers its field', inputs.length === 1, 'got ' + inputs.length)
  check('the rejection reason is shown', /invalid x-api-key/.test(text(tree)))
}
{
  // The GitHub token is collectable now, with the save as the authorization.
  const base = {
    codex: null, claude: null, flagscale: null, machineSource: 'local', jumpserver: null,
  }
  const absent = cred({ state: { ...base, github: { supported: true, env: 'GITHUB_TOKEN', configured: false, writable: true, source: null, ambient: false } } })
  const absentInputs = find(absent, 'input').filter(i => i.props.type === 'password')
  check('a github token offers a field', absentInputs.length === 1, 'got ' + absentInputs.length)
  check('the anonymous rate limit is explained', /60 per hour/.test(text(absent)))
  check('the token is never sent over HTTP, and says so', /never over HTTP/i.test(text(absent)))

  /*
   * An ambient token (the shell exported GITHUB_TOKEN) STILL offers a field.
   * The credential store always accepts a write and a stored value overrides
   * the environment, so refusing here was the bug behind "cannot configure".
   * The field is shown with a note that saving overrides the environment one.
   */
  const ambient = cred({ state: { ...base, github: { supported: true, env: 'GITHUB_TOKEN', configured: true, writable: true, source: 'env', ambient: true } } })
  check('an ambient token still offers a field',
    find(ambient, 'input').filter(i => i.props.type === 'password').length === 1,
    'got ' + find(ambient, 'input').filter(i => i.props.type === 'password').length)
  check('an ambient token names its source', /env/.test(text(ambient)))
  check('an ambient token explains the override', /overrides|takes precedence/i.test(text(ambient)))

  // A token stored in our own managed file shows done, with Replace available.
  const stored = cred({ state: { ...base, github: { supported: true, env: 'GITHUB_TOKEN', configured: true, writable: true, source: 'file', ambient: false } } })
  check('a stored token shows done',
    find(stored, 'input').filter(i => i.props.type === 'password').length === 0)
  check('a stored token offers replace', /Replace/.test(text(stored)))

  /*
   * A signed-in `gh` CLI authenticates collection on its own (the dashboard
   * tries `gh api` first), so a missing token is no longer "60 per hour".
   * This was the report: a user with gh signed in was told they had no auth.
   */
  const noTok = { supported: true, env: 'GITHUB_TOKEN', configured: false, writable: true, source: null, ambient: false }
  const ghOnly = cred({ state: { ...base, github: { ...noTok, cli: { installed: true, authenticated: true } } } })
  check('gh signed in: no token field is demanded',
    find(ghOnly, 'input').filter(i => i.props.type === 'password').length === 0,
    'got ' + find(ghOnly, 'input').filter(i => i.props.type === 'password').length)
  check('gh signed in: says so', /signed in with the GitHub CLI/.test(text(ghOnly)))
  check('gh signed in: never claims the anonymous limit', !/60 per hour[^.]*$|no token \u2014 anonymous/.test(text(ghOnly)))
  check('gh signed in: a token can still be added', /Add a token anyway/.test(text(ghOnly)))

  // Both ways at once: still green, and names the token as the fallback.
  const both = cred({ state: { ...base, github: { ...noTok, configured: true, source: 'file', cli: { installed: true, authenticated: true } } } })
  check('gh and token: both reported', /signed in with the GitHub CLI/.test(text(both)) && /fallback/.test(text(both)))

  // gh installed but signed out: back to the token, field shown.
  const signedOut = cred({ state: { ...base, github: { ...noTok, cli: { installed: true, authenticated: false } } } })
  check('gh signed out: the token field is offered',
    find(signedOut, 'input').filter(i => i.props.type === 'password').length === 1)
  check('gh signed out: the anonymous limit is stated', /no token \u2014 anonymous reads are limited to 60 per hour/.test(text(signedOut)))

  // A build without the credential service cannot store one at all.
  const unsupported = cred({ state: { ...base, github: { supported: false, configured: false, writable: false, source: null, ambient: false } } })
  check('an unsupported build offers no token field',
    find(unsupported, 'input').filter(i => i.props.type === 'password').length === 0)

  // Saving does not take effect until the dashboard restarts.
  const saved = cred({
    state: { ...base, github: { supported: true, env: 'GITHUB_TOKEN', configured: true, writable: true, source: 'file', ambient: false } },
    restart: true,
  })
  check('a saved token asks for a restart', /Restart the dashboard/i.test(text(saved)))
}
{
  // When machines do not come from JumpServer, its password is irrelevant.
  const tree = cred({
    state: {
      codex: null,
      claude: { available: true, configured: true, authenticated: false, error: null },
      flagscale: null,
      machineSource: 'static',
      jumpserver: { enabled: false, authenticated: false, passwordSaved: false, canRemember: false, assetCount: 0, error: null },
    },
  })
  check('jumpserver is hidden when it is not the machine source', !/JumpServer password/.test(text(tree)))
}

// --- RepoCard ---
// Hook order: repo, busy, error.
const repoState = (over = {}) => [
  over.repo !== undefined ? over.repo : null,
  over.busy || false,
  over.error !== undefined ? over.error : null,
]
const repoCard = over => render(probe.RepoCard, { t, project: { id: 'vllm', label: 'vLLM-Plugin-FL' } }, repoState(over))
const REPO = {
  supported: true, project: 'vllm', label: 'vLLM-Plugin-FL', known: true,
  present: true, adopted: false, workspace: null, stale: false,
  name: 'vllm-plugin-FL', branch: '0.4.0-dev', remote: 'flagos-ai/vllm-plugin-FL',
}
{
  check('renders nothing before it loads', repoCard({ repo: null }) === null)
  check('renders nothing without sidebar support', repoCard({ repo: { supported: false } }) === null)
}
{
  const tree = repoCard({ repo: { ...REPO, known: false } })
  check('an unconfigured project says so', /no repository recorded/i.test(text(tree)))
}
{
  const tree = repoCard({ repo: REPO })
  const body = text(tree)
  check('a detected repo shows its directory name', body.includes('vllm-plugin-FL'))
  check('a detected repo shows its branch', body.includes('0.4.0-dev'))
  check('a detected repo offers adoption', /Add to sidebar/.test(body))
  check('a detected repo offers no conversation yet', !/Start a conversation/.test(body))
}
{
  const tree = repoCard({ repo: { ...REPO, present: false } })
  const body = text(tree)
  check('a missing repo is flagged', /not on disk yet/i.test(body))
  check('a missing repo shows a clone command instead of running one', /git clone https:\/\/github\.com\/flagos-ai\/vllm-plugin-FL\.git/.test(body))
  check('a missing repo cannot be adopted', !/Add to sidebar/.test(body))
}
{
  const tree = repoCard({ repo: { ...REPO, adopted: true, workspace: 'ws-1' } })
  const body = text(tree)
  check('an adopted repo confirms it is in the sidebar', /In the sidebar/.test(body))
  check('an adopted repo offers a conversation', /Start a conversation here/.test(body))
}
{
  // A path must never reach the browser, so no card may print one.
  const tree = repoCard({ repo: { ...REPO, adopted: true, workspace: 'ws-1' } })
  check('no filesystem path is rendered', !/(^|[^A-Za-z])[A-Za-z]:[\\/]/.test(text(tree)))
}
{
  // The seeded prompt must carry the project and branch, with no placeholder left.
  const prompt = t.repoSessionPrompt.replace('{project}', 'vLLM-Plugin-FL').replace('{branch}', '0.4.0-dev')
  check('the seeded prompt substitutes both fields', !/\{project\}|\{branch\}/.test(prompt))
  check('the seeded prompt names the project and branch', prompt.includes('vLLM-Plugin-FL') && prompt.includes('0.4.0-dev'))
}

// --- status dot, placeholders and pending labels ---
{
  // The pulsing class is what tells a reader which rows are live, so it has to
  // appear for executing work and stay off everything that has settled.
  for (const status of ['running', 'starting', 'interrupting']) {
    const on = classes(render(probe.Dot, { status }))
    check('a ' + status + ' task pulses', on.has('flup-dot-live'))
  }
  for (const status of ['completed', 'failed', 'interrupted', 'prepared', 'unknown', '']) {
    const off = classes(render(probe.Dot, { status }))
    check('a ' + (status || 'blank') + ' task does not pulse', !off.has('flup-dot-live'))
  }
}
{
  // The halo is drawn with currentColor, so `color` has to be set alongside
  // the dot's own background or the ring renders in the inherited text colour.
  const live = render(probe.Dot, { status: 'running' })
  check('a live dot sets color for its halo', typeof live.props.style.color === 'string')
  check('a live dot still sets its own fill', typeof live.props.style.background === 'string')
  const idle = render(probe.Dot, { status: 'completed' })
  check('a settled dot sets no halo colour', idle.props.style.color === undefined)
}
{
  // A dot is decoration beside a word that already states the status.
  const dot = render(probe.Dot, { status: 'running' })
  check('a dot is hidden from assistive technology', dot.props['aria-hidden'] === true)
}
{
  const skeleton = render(probe.Skeleton, { rows: 4, label: t.loading })
  const bars = []
  const walk = n => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    if (n.props && n.props.className === 'flup-skel') bars.push(n)
    ;[n.props && n.props.children, n.children].flat(Infinity).forEach(walk)
  }
  walk(skeleton)
  check('a skeleton renders the requested number of bars', bars.length === 4)
  check('a skeleton announces itself as a status', skeleton.props.role === 'status')
  check('a skeleton carries a readable label', skeleton.props['aria-label'] === t.loading)
  check('skeleton bars vary in width', new Set(bars.map(b => b.props.style.width)).size > 1)
  // Guard the degenerate case: a caller asking for nothing still shows
  // something, otherwise the block collapses and the layout jumps.
  check('a skeleton never renders zero bars', (() => {
    const none = []
    const w = n => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) return n.forEach(w)
      if (n.props && n.props.className === 'flup-skel') none.push(n)
      ;[n.props && n.props.children, n.children].flat(Infinity).forEach(w)
    }
    w(render(probe.Skeleton, { rows: 0 }))
    return none.length === 1
  })())
}
{
  // A spinner replaces nothing: the label stays, so the button keeps saying
  // what it is doing rather than becoming a bare animation.
  const pending = render(probe.Pending, { label: 'Deploying' })
  check('a pending button keeps its label', text(pending).includes('Deploying'))
  check('a pending button shows a spinner', classes(pending).has('flup-spin'))
}

// --- devices are independent of project and branch ---
{
  // The fleet is shared: the dashboard returns a byte-identical payload for
  // every project and its route takes no branch. So the device view must not
  // sit beside the per-branch views, and must not carry a branch picker.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [
    { host_count: 2, updated_at: '2026-01-01T00:00:00Z', hosts: [HOST] },
    null, false, null,
  ])
  const body = text(tree)
  check('the device heading explains why it has no branch', find(tree, 'div').some(el => el.props.title === t.devicesNote))
  check('the device view offers a full list', body.includes(t.deviceFull))
  const cards = render(probe.DeviceTable, find(tree, probe.DeviceTable)[0].props)
  check('the device view opens with the web card grid', classes(cards).has('device-grid') && classes(cards).has('device-card'))
  check('the device view has no branch selector', find(tree, 'select').length === 0)
  check('the device view offers its own refresh', body.includes(t.refreshDevices))
  // The stand-in records child components without rendering them, so the
  // table is asserted by its presence here and by its own render below.
  check('the device view mounts the host table', find(tree, probe.DeviceTable).length === 1)
}
// Device view state order: devices, error, busy, backend.
const FLEET_BODY = { host_count: 3, updated_at: '2026-01-01T00:00:00Z', hosts: FLEET }
{
  // Counters are shown as ratios: "4 free" means nothing without the total it
  // is drawn from, so a bare count is a regression.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [FLEET_BODY, null, false, null])
  const body = text(tree)
  // One of three hosts has verdict free and is not stale.
  check('idle hosts are shown against the total', /1\/3/.test(body))
  // free 4+0+2 of total 8+8+16.
  check('free cards are shown against the total', /6\/32/.test(body))
  check('unreadable cards are called out', body.includes(t.statUnknown) && /\b2\b/.test(body))
  check('stale hosts are called out', body.includes(t.statStale))
}
{
  // The upstream summary describes the whole fleet, so it must not be used:
  // it would report 57 hosts above a table of three.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [
    { ...FLEET_BODY, summary: { hosts: 57, online: 57, free_hosts: 22, total_cards: 576, free_cards: 293, unknown_cards: 99 } },
    null, false, null,
  ])
  const body = text(tree)
  check('the headline ignores the fleet-wide summary', !/57|293\/576/.test(body))
  check('the headline counts only the hosts on screen', /1\/3/.test(body) && /6\/32/.test(body))
}
{
  // Zero unreadable cards is the normal case; a permanent "unknown 0" would
  // train the eye to skip the line, so it is omitted entirely.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [
    { host_count: 1, hosts: [HOST] }, null, false, null,
  ])
  const body = text(tree)
  check('no unreadable-card notice when there are none', !body.includes(t.statUnknown))
  check('no stale notice when nothing is stale', !body.includes(t.statStale))
}
{
  // An empty or not-yet-populated payload must not render "undefined"/"NaN".
  for (const [label, payload] of [['empty', { host_count: 0, hosts: [] }], ['bare', {}]]) {
    const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [payload, null, false, null])
    check('a ' + label + ' payload renders no undefined text', !/undefined|NaN/.test(text(tree)))
  }
}

// --- the backend filter ---
{
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [FLEET_BODY, null, false, null])
  const chips = find(tree, 'button').filter(b => b.props.className && b.props.className.includes('flup-chip'))
  const labels = chips.map(c => text(c).trim())
  check('the filter offers one chip per backend plus all', chips.length === 3)
  check('the all-hardware chip carries the fleet size', labels.includes(`${t.allBackends} (3)`))
  // Ordered by host count, so the vendors with most machines come first.
  check('backend chips carry their host counts', labels[1] === 'cuda (2)' && labels[2] === 'ascend (1)')
  check('all hardware is selected by default', chips[0].props['aria-pressed'] === true)
  check('no backend chip is pressed by default', chips.slice(1).every(c => c.props['aria-pressed'] === false))
}
{
  // Selecting a backend narrows the table and the headline together.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [FLEET_BODY, null, false, 'ascend'])
  const body = text(tree)
  const table = find(tree, probe.DeviceTable)[0]
  check('a selected backend narrows the host list', table.props.hosts.length === 1)
  check('a selected backend keeps only its own hosts', table.props.hosts[0].backend === 'ascend')
  // The one ascend host is partial and stale, so no host counts as idle.
  check('the headline follows the selection', /0\/1/.test(body) && /2\/16/.test(body))
  const chips = find(tree, 'button').filter(b => b.props.className && b.props.className.includes('flup-chip'))
  check('the selected chip is pressed', chips.find(c => text(c).includes('ascend')).props['aria-pressed'] === true)
  check('the all chip is not pressed while filtering', chips[0].props['aria-pressed'] === false)
}
{
  // A filter pinned to a backend that has left the fleet would show an empty
  // table with no way to tell why, so it falls back to showing everything.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [FLEET_BODY, null, false, 'gone'])
  const table = find(tree, probe.DeviceTable)[0]
  check('an unknown backend falls back to the whole fleet', table.props.hosts.length === 3)
  const chips = find(tree, 'button').filter(b => b.props.className && b.props.className.includes('flup-chip'))
  check('the all chip is pressed after a fallback', chips[0].props['aria-pressed'] === true)
}
{
  // The bastion labels hardware bilingually ("NVIDIA / 英伟达"), which is fine
  // in a table cell and far too wide for a chip: thirteen of them wrapped to
  // six lines at a narrow panel width. Each chip shows the half matching the
  // active locale, with the full name on the title attribute.
  const en = probe.dictFor(null)
  const zh = probe.dictFor({ getSnapshot: () => ({ active: 'zh-CN' }) })
  check('an english panel keeps the latin half', probe.shortBackend('NVIDIA / 英伟达', en) === 'NVIDIA')
  check('a chinese panel keeps the CJK half', probe.shortBackend('NVIDIA / 英伟达', zh) === '英伟达')
  check('a multi-word vendor still splits', probe.shortBackend('Moore Threads / 摩尔线程', en) === 'Moore Threads')
  // Anything that is not exactly "latin / CJK" is returned untouched, so a
  // vendor that adds a name or drops the separator is not truncated.
  for (const odd of ['cuda', '', 'A / B / C', 'NVIDIA /', 'Ascend / 昇腾 / 910']) {
    check('an unsplittable name passes through: ' + JSON.stringify(odd), probe.shortBackend(odd, zh) === odd)
  }
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [
    { host_count: 1, hosts: [{ ...HOST, backend: 'NVIDIA / 英伟达' }, { ...HOST, id: 'x', backend: 'Ascend / 昇腾' }] },
    null, false, null,
  ])
  const chips = find(tree, 'button').filter(b => b.props.className && b.props.className.includes('flup-chip'))
  const vendor = chips.find(c => text(c).includes('NVIDIA'))
  check('a chip shortens its label', text(vendor).trim() === 'NVIDIA (1)')
  check('a chip keeps the full name in its title', vendor.props.title === 'NVIDIA / 英伟达')
}
{
  // A single-vendor fleet has nothing to filter, so the row is not drawn.
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: true }, [
    { host_count: 1, hosts: [HOST] }, null, false, null,
  ])
  const chips = find(tree, 'button').filter(b => b.props.className && b.props.className.includes('flup-chip'))
  check('one backend draws no filter row', chips.length === 0)
}
{
  const table = render(probe.DeviceTable, { hosts: FLEET, t })
  const body = text(table)
  check('the host table names each host', /host-alpha/.test(body) && /host-gamma/.test(body))
  check('the host table shows free cards against the total', /4\/8/.test(body))
  check('the host table states each verdict', /free/.test(body) && /partial/.test(body))
  check('the host table names the card model', /A100-SXM4-40GB/.test(body))
  // Stale data looks identical to fresh data otherwise, and acting on a stale
  // free count is how two tasks land on one machine.
  check('the host table marks a stale host', body.includes(t.stale))
  check('an empty host list says so', text(render(probe.DeviceTable, { hosts: [], t })).includes(t.noDevices))
}
{
  // A down dashboard must say so rather than render an empty fleet, which
  // would read as "no machines" instead of "not connected".
  const tree = render(probe.DeviceView, { t, project: { id: 'vllm' }, running: false })
  check('a stopped dashboard explains the empty fleet', text(tree).includes(t.dashboardDown))
}
{
  // Devices used to be a third tab next to backends and tasks. Guard the
  // separation so it is not quietly reintroduced.
  const project = render(probe.ProjectView, { project: { id: 'vllm', label: 'vLLM' }, running: true, t }, [
    '0.4.0-dev', ['0.4.0-dev'], { backends: [] }, [], null, false, 'backends', null, null, true,
  ])
  const labels = find(project, 'button').map(b => text(b).trim())
  check('the project view no longer tabs to devices', !labels.includes(t.tabDevices))
  check('the project view keeps its backend tab', labels.includes(t.tabBackends))
  check('the project view keeps its task tab', labels.includes(t.tabTasks))
  check('the project view no longer refreshes devices', !labels.some(l => l.includes(t.refreshDevices)))
  check('the project view keeps its branch refresh', labels.some(l => l.includes(t.refreshBranch)))
}
{
  // The per-branch load must not fetch the fleet: that request is the
  // expensive one and it would repeat on every branch change. Slice from
  // ProjectView specifically, since the device view has a `load` of its own.
  const from = src.indexOf('function ProjectView(')
  const load = src.slice(src.indexOf('const load = React.useCallback', from), src.indexOf('// Poll while mounted', from))
  check('the branch load exists to be checked', load.length > 0 && load.length < 2000)
  check('the branch load does not fetch devices', !load.includes('/api/devices'))
  check('the branch load still fetches tasks', load.includes('/api/adaptation-tasks'))
}

// --- invariants ---
check('browser storage is reserved for the update-version handoff',
  !/localStorage|sessionStorage|document\.cookie/.test(src.replace('function activationStorage() { return window.sessionStorage }', '')))

test('the web navigation retains update and web actions and a global Workflow page', t => {
  const locale = { getSnapshot: () => ({ active: 'zh-CN' }) }
  const zh = probe.dictFor(locale)
  t.mock.method(React, 'useContext', () => ({ get: name => name === 'locale' ? locale : null }))
  const projects = [{ id: 'alpha' }, { id: 'beta' }]
  const panel = render(probe.Panel, {}, [0, { running: true, port: 8123 }, projects, 'workflow', null, false, false, { complete: true }])
  const header = find(panel, 'header')[0]
  const update = find(header, probe.UpdateButton)[0]
  assert.equal(text(render(probe.UpdateButton, update.props)).trim(), '检查更新')
  const link = find(header, 'a')[0]
  assert.equal(text(link).trim(), '打开网页版')
  assert.equal(link.props.href, 'http://127.0.0.1:8123/')
  const nav = find(find(panel, 'nav'), 'button')
  assert.deepEqual(nav.map(el => text(el).trim()), [zh.tabDevices, zh.workflow, 'alpha', 'beta', zh.deployRailDone])
  assert.equal(nav[1].props['aria-current'], 'page')
  const page = find(panel, probe.WorkflowPage)[0]
  const sessionPanel = render(probe.WorkflowPage, page.props, ['flagscale'])
  assert.match(text(sessionPanel), /FlagScale 会话/)
  const sessionList = sessionPanel.children.find(c => c.type?.name === 'FlagScaleSessions')
  const items = [
    { key: 'alpha/1', project: 'alpha', id: 'b'.repeat(32), branch: 'main', title: 'Live', status: 'running', archived: false },
    { key: 'beta/2', project: 'beta', id: 'c'.repeat(32), branch: 'test', title: 'Old', status: 'completed', archived: true },
  ]
  const currentList = render(sessionList.type, sessionList.props, [items])
  assert.equal(text(find(currentList, 'a')[0]).trim(), 'Live')
  assert.ok(find(currentList, 'button').find(button => text(button).trim() === '归档').props.disabled)
  const history = render(sessionList.type, sessionList.props, [items, true])
  assert.equal(find(history, 'a')[0].props.href, 'http://127.0.0.1:8123/sessions?project=beta&session=' + items[1].id)
  assert.match(text(history), /恢复/)
  assert.doesNotMatch(text(history), /重命名/)
  const runs = find(render(probe.WorkflowPage, page.props, ['runs']), probe.WorkflowRuns)[0]
  assert.equal(runs.props.projects, projects)
  const task = 'a'.repeat(32)
  const conversation = render(probe.WorkflowRuns, runs.props, [[{
    id: '1', key: 'alpha/1', project: 'alpha', executor: 'flagscale', task, status: 'failed', platforms: [],
  }], null, [], null, 'alpha/1'])
  assert.equal(find(conversation, 'a')[0].props.href,
    'http://127.0.0.1:8123/sessions?project=alpha&session=' + task)
  assert.doesNotMatch(src, /run\.prFormat|PR 描述模板|PR description template/)
  const table = render(probe.WorkflowRuns, runs.props, [[], null, []])
  assert.ok(classes(table).has('run-list'))
  assert.equal(find(table, 'th').length, 0)
  assert.ok(classes(table).has('stats-row'))
  const form = render(probe.WorkflowPage, page.props, ['launch', 'beta'])
  const choices = find(form, 'button').filter(el => el.props.className.includes('nwf-proj-btn'))
  assert.deepEqual(choices.map(el => el.props['aria-pressed']), [false, true])
})

test('upgrade defaults to CUDA independently of adaptation and allows an explicit override', () => {
  const props = { t, project: { id: 'switch-demo' }, branch: 'main' }
  const options = { machines: [MACHINE, { ...MACHINE, id: 'other', backend: 'musa' }] }
  const draw = form => render(probe.LaunchWorkflowCard, props, [form, options, []])
  const select = (tree, name) => find(tree, 'select').find(el => el.props.id === 'nwf-' + name)
  const change = (tree, name, value) => {
    select(tree, name).props.onChange({ target: { value } })
    return draw(hookValues[0])
  }
  const toggle = tree => find(tree, 'button').find(el => el.props.id === 'nwf-machine')
  const list = tree => find(tree, 'div').find(el => el.props.id === 'nwf-machines')
  const radios = tree => find(list(tree), 'input')
  let tree = draw({ executor: 'harness', kind: 'backend_adapt', backend: 'musa', profile: 'other', goal: '' })
  tree = change(tree, 'type', 'version_upgrade')
  assert.equal(select(tree, 'backend').props.value, 'cuda')
  assert.match(text(select(tree, 'backend')), /NVIDIA CUDA/)
  assert.match(text(toggle(tree)), /Choose a machine \(1\)/)
  assert.equal(list(tree).props.hidden, true)
  toggle(tree).props.onClick()
  tree = render(probe.LaunchWorkflowCard, props, hookValues)
  assert.equal(list(tree).props.hidden, false)
  assert.deepEqual(radios(tree).map(el => el.props.value), ['', MACHINE.id])
  radios(tree)[1].props.onChange()
  tree = render(probe.LaunchWorkflowCard, props, hookValues)
  assert.equal(list(tree).props.hidden, true)
  assert.match(text(toggle(tree)), /host-alpha/)
  tree = change(tree, 'backend', 'musa')
  assert.equal(select(tree, 'backend').props.value, 'musa')
  assert.deepEqual(radios(tree).map(el => el.props.value), ['', 'other'])
  tree = change(tree, 'type', 'backend_adapt')
  assert.equal(select(tree, 'backend').props.value, 'musa')
  assert.match(text(select(tree, 'type')), /Precision alignment/)
  tree = change(tree, 'type', 'precision_check')
  assert.equal(select(tree, 'type').props.value, 'precision_check')
  assert.match(text(tree), /same-framework vanilla reference/)
  assert.equal(find(tree, 'li').length, 8)
  assert.match(text(tree), /infer-precision-check/)
  assert.equal(select(tree, 'backend').props.value, '')
  assert.equal(toggle(tree).props.disabled, true)
  assert.equal(find(tree, 'input').filter(el => el.props.id?.startsWith('nwf-precision-')).length, 4)
  assert.equal(find(tree, 'button').at(-1).props.disabled, true)
  tree = change(tree, 'backend', 'musa')
  assert.match(text(tree), /Harness · musa/)
  assert.equal(toggle(tree).props.disabled, false)
  tree = change(tree, 'backend', '')
  assert.match(text(tree), /Select the backend to check for precision alignment/)
})

test('machine cache can be re-read in place without discovery or losing the workflow draft', async mt => {
  const requests = []; let payload = {}, effects
  mt.mock.method(React, 'useEffect', (fn, deps) => { effects.push({ fn, deps }) })
  mt.mock.method(sandbox, 'fetch', async (url, init) => {
    requests.push([url, init.method || 'GET']); return { ok: true, text: async () => JSON.stringify(payload) }
  })
  const props = { t, project: { id: 'cache-demo' }, branch: 'main' }
  function draw(state) {
    effects = []
    return render(probe.LaunchWorkflowCard, props, state)
  }
  let tree = draw([{ executor: 'flagscale', profile: '', goal: 'keep this draft' }, null, []])
  const runCacheEffect = async () => {
    effects.find(e => e.deps.includes(props.project.id) && e.deps.length === 2).fn()
    await new Promise(resolve => setImmediate(resolve))
    tree = draw(hookValues)
  }
  assert.match(text(tree), /Loading/i)
  await runCacheEffect()
  assert.match(text(tree), /Could not read the device cache/)
  const reload = () => find(tree, 'button').find(b => text(b).trim() === t.reloadMachines).props.onClick()
  reload(); tree = draw(hookValues); payload = { machines: [] }; await runCacheEffect()
  assert.match(text(tree), /No matching compute machines/)
  reload(); tree = draw(hookValues); payload = { machines: [MACHINE] }; await runCacheEffect()
  assert.match(text(tree), /Choose a machine \(1\)/)
  assert.equal(find(tree, 'textarea')[0].props.value, 'keep this draft')
  assert.deepEqual(find(tree, 'input').filter(el => el.props.type === 'radio').map(el => el.props.value), [MACHINE.id])
  assert.deepEqual(requests, Array(3).fill(['/fl-upgrade/task-options?project=cache-demo', 'GET']))
})

test('workflow execution targets one real session or one dashboard task, never both', async t => {
  const calls = []
  const session = {
    async rename() { return { ok: true } },
    async prompt(parts, mode) {
      calls.push(['prompt', mode, parts[0].text])
      return { ok: true, value: { accepted: true } }
    },
  }
  const services = {
    sessions: {
      async create({ workspaceId }) { calls.push(['create', workspaceId]); return 'new' },
      using(id, options, fn) {
        assert.equal(id, 'new')
        return fn({ ready: Promise.resolve({ session }) })
      },
    },
    uiWorkspace: { openSession(id) {
      const receipt = probe.VIEW_CACHE.get('launch:demo\u0000receipt')
      calls.push(['open', id, receipt?.accepted])
    } },
  }
  const ctx = { get: key => services[key] }
  t.mock.method(React, 'useContext', () => ctx)
  let existingTasks = []
  t.mock.method(sandbox, 'fetch', async (url, init) => {
    if (decodeURIComponent(url).includes('/api/adaptation-tasks')) {
      return { ok: true, text: async () => JSON.stringify({ tasks: existingTasks }) }
    }
    const body = JSON.parse(init.body)
    calls.push([body.state || body.op || url.split('/').pop(), body])
    if (body.op === 'create') return { ok: true, text: async () => JSON.stringify({
      command: { action: 'start', project: body.project, run_id: body.request_id, branch: body.branch,
        prompt: [body.branch, body.backend, body.upstream, body.goal].join(' ') },
    }) }
    return { ok: true, text: async () => JSON.stringify({ ok: true, workspace: 'project-ws', task: 'remote' }) }
  })
  const props = { t: probe.dictFor('en'), branch: 'main', project: { id: 'demo' }, onCreated() {} }
  const launch = (form, options) => {
    const tree = render(probe.LaunchWorkflowCard, props, [form, options, []])
    return find(tree, 'button').at(-1)
  }
  const form = { executor: 'harness', backend: '', goal: 'Check kernels', upstream: 'v1.2', profile: '' }
  const button = launch(form, {})
  assert.equal(button.props.disabled, false, 'no FlagScale or machine required')
  await button.props.onClick()
  assert.deepEqual(calls.map(c => c[0]), ['create', 'adopt-repo', 'create', 'created', 'prompt', 'accepted', 'open'])
  assert.equal(calls[0][1].backend, 'cuda')
  assert.deepEqual(calls[1][1], { project: 'demo' })
  assert.equal(calls[2][1], 'project-ws')
  assert.equal(calls[4][1], 'queue')
  for (const token of ['main', 'cuda', 'v1.2', 'Check kernels']) assert.ok(calls[4][2].includes(token))
  assert.equal(calls[6][1], 'new')
  assert.equal(calls[6][2], true, 'acceptance saved before navigation unmounts the panel')
  probe.dropCache('launch:demo\u0000receipt')
  calls.length = 0
  await launch({ ...form, kind: 'precision_check', precisionBackend: 'cuda', precisionGoal: 'check',
    precision: { model: 'test', threshold: '0.01' } }, { machines: [MACHINE] }).props.onClick()
  assert.equal(calls[0][1].goal, 'check\n模型与修订：test\n验收阈值：0.01')
  probe.dropCache('launch:demo\u0000receipt')
  calls.length = 0
  existingTasks = [{ backend: 'cuda', branch: 'main' }]
  await launch(form, {}).props.onClick()
  assert.deepEqual(calls, [], 'a taken pair blocks direct submission before it starts a session')
  await launch({ ...form, dry: true }, {}).props.onClick()
  assert.deepEqual(calls, [])
  const remote = { ...form, executor: 'flagscale', profile: MACHINE.id }
  const options = { machines: [MACHINE], providers: { flagscale: { available: true } }, workspaceSupported: true }
  assert.equal(launch(remote, {}).props.disabled, true)
  assert.equal(launch({ ...remote, kind: 'backend_adapt', backend: 'other' }, options).props.disabled, true)
  assert.equal(launch({ ...form, kind: 'backend_adapt' }, options).props.disabled, true)
  assert.equal(launch(remote, { ...options, machines: [{ ...MACHINE, backend: 'other' }] }).props.disabled, true)
  await launch(remote, options).props.onClick()
  assert.deepEqual(calls.map(c => c[0]), ['launch-task'])
  assert.equal(calls[0][1].provider, 'flagscale')
  assert.equal(calls[0][1].profile, MACHINE.id)
  assert.equal(calls[0][1].workflow.backend, 'cuda')
  calls.length = 0
  session.prompt = async () => ({ ok: false, error: { message: 'refused' } })
  await assert.rejects(probe.runNative(ctx, 'project-ws', 'title', 'goal', id => calls.push(['saved', id])), /refused/)
  assert.deepEqual(calls, [['create', 'project-ws'], ['saved', 'new']])
})

test('checkpoint continuation prompts only the idle original workspace member with the delivery key', async t => {
  const calls = [], reports = [], member = { running: false }
  const services = {
    workspaces: { list: { getSnapshot: () => ({ items: [{workspaceId:'repo',sessionIds:['s']}], archivedSessionIds:[] }) } },
    sessions: { list: { getSnapshot: () => ({byId:{s:member}}) }, using: async (id, _, fn) => fn({ready: Promise.resolve({session:{
      prompt: async (content, mode, unused, key) => { calls.push([id, content[0].text, mode, key]); return {ok:true,value:{accepted:true}} },
    }})}) },
  }
  const ctx = { get: k => services[k] }
  t.mock.method(sandbox, 'fetch', async (url, init) => {
    if (url.endsWith('/repos')) return {ok:true,text:async()=>JSON.stringify({repos:[{project:'vllm',workspace:'repo'}]})}
    reports.push(JSON.parse(init.body).state)
    return {ok:true,text:async()=>'{}'}
  })
  const cmd = {action:'continue',project:'vllm',session:'s',run_id:'run',ticket:'ticket',prompt:'Next checkpoint'}
  await probe.deliver(ctx,cmd)
  member.running = true
  await assert.rejects(probe.deliver(ctx,cmd), /busy/)
  assert.deepEqual(calls,[['s','Next checkpoint','queue','ticket']])
  assert.deepEqual(reports,['accepted','failed'])
})

test('step recovery prompts the original idle session with its delivery key', async t => {
  const calls = [], reports = [], member = { running: false }
  const services = {
    workspaces: { list: { getSnapshot: () => ({ items: [{workspaceId:'repo',sessionIds:['s']}], archivedSessionIds:[] }) } },
    sessions: { list: { getSnapshot: () => ({byId:{s:member}}) }, using: async (id, _, fn) => fn({ready: Promise.resolve({session:{
      prompt: async (content, mode, unused, key) => { calls.push([id, content[0].text, mode, key]); return {ok:true,value:{accepted:true}} },
    }})}) },
  }
  const ctx = { get: k => services[k] }
  t.mock.method(sandbox, 'fetch', async (url, init) => {
    if (url.endsWith('/repos')) return {ok:true,text:async()=>JSON.stringify({repos:[{project:'vllm',workspace:'repo'}]})}
    reports.push(JSON.parse(init.body).state)
    return {ok:true,text:async()=>'{}'}
  })
  const cmd = {action:'retry',project:'vllm',session:'s',run_id:'run',ticket:'ticket',prompt:'Redo step 1'}
  await probe.deliver(ctx,cmd)
  member.running = true
  await assert.rejects(probe.deliver(ctx,cmd), /busy/)
  assert.deepEqual(calls,[['s','Redo step 1','queue','ticket']])
  assert.deepEqual(reports,['accepted','failed'])
})

test('reopening uses the exact workspace member and excludes archived or unrelated sessions', t => {
  const opened = []
  const services = {
    workspaces: { list: { getSnapshot: () => ({
      items: [{ workspaceId: 'a', sessionIds: ['s1', 's2'] }, { workspaceId: 'b', sessionIds: ['s3'] }],
      archivedSessionIds: ['s2'],
    }) } },
    sessions: { list: { getSnapshot: () => ({ byId: { s1: { title: 'Run', running: true }, s2: {}, s3: {} } }) } },
    uiWorkspace: { openSession: id => opened.push(id) },
  }
  t.mock.method(React, 'useContext', () => ({ get: key => services[key] }))
  const tree = render(probe.WorkspaceSessions, { t: probe.dictFor('en'), workspaceId: 'a' })
  const buttons = find(tree, 'button')
  assert.equal(buttons.length, 1)
  buttons[0].props.onClick()
  assert.deepEqual(opened, ['s1'])
})

test('workflow attention shortcut opens evidence, never counts completed sessions as passes', () => {
  const props = { projects: [{ id: 'p' }], t }
  const gate = { blocked: true, status: 'reported', step: 1, label: '精度对齐报告' }
  const run = { key: 'p/1', project: 'p', executor: 'flagscale', branch: 'dev', backend: 'cuda',
    kind: 'precision_check', status: 'completed', steps: [gate.label], checkpoint_gate: gate, platforms: [] }
  let tree = render(probe.WorkflowRuns, props, [[run], '12:00', []])
  assert.deepEqual(find(tree, 'div').filter(el => el.props.className === 'stat-val').map(el => text(el).trim()), ['1','0','0','1','0'])
  const shortcut = find(tree, 'button').find(el => text(el).includes('Review the precision report'))
  shortcut.props.onClick()
  tree = render(probe.WorkflowRuns, props, hookValues)
  assert.ok(classes(tree).has('checkpoint-history'))
  assert.match(text(tree), /dev · cuda · FlagScale/)
})

test('archived idle sessions disappear from the workflow cards and counters immediately', t => {
  const state = { archivedSessionIds: ['s1'] }
  t.mock.method(React, 'useContext', () => ({ get: () => ({ list: { getSnapshot: () => state } }) }))
  const props = { projects: [{ id: 'vllm' }], t: probe.dictFor('en') }
  const rows = ['s1', 's2'].map(session => ({ project: 'vllm', key: session, session,
    id: session, executor: 'harness', status: 'waiting_approval', platforms: [] }))
  const renderRuns = () => render(probe.WorkflowRuns, props, [rows, '12:00', []])
  const tree = renderRuns()
  assert.equal(find(tree, probe.PipelineBar).length, 1)
  assert.equal(text(find(tree, 'div').find(row => row.props.className === 'stat-val')).trim(), '1')
  state.archivedSessionIds = []
  assert.equal(find(renderRuns(), probe.PipelineBar).length, 2)
})

test('linking an existing task workspace session sends only a reference', async t => {
  const calls = []
  const id = 'session-00000000-1111-2222-3333-444444444444'
  const linkTask = { project: 'sample', task: 'a'.repeat(32) }
  const services = {
    workspaces: { list: { getSnapshot: () => ({
      items: [{ workspaceId: 'ws', sessionIds: [id] }], archivedSessionIds: [],
    }) } },
    sessions: { list: { getSnapshot: () => ({ byId: { [id]: { title: 'Work' } } }) } },
    uiWorkspace: { openSession() { assert.fail('unexpected navigation') } },
  }
  t.mock.method(React, 'useContext', () => ({ get: key => services[key] }))
  t.mock.method(sandbox, 'fetch', async (url, init) => {
    calls.push([url, JSON.parse(init.body)])
    return { ok: true, text: async () => '{"ok":true}' }
  })
  const props = { t: probe.dictFor('en'), workspaceId: 'ws', linkTask }
  const tree = render(probe.WorkspaceSessions, props)
  assert.deepEqual(calls, [])
  await find(tree, 'button')[1].props.onClick()
  assert.deepEqual(calls, [['/fl-upgrade/link-dsh-session', { ...linkTask, dsh_session_id: id }]])
  assert.equal(find(render(probe.WorkspaceSessions, props), 'button').length, 1)
})

test('workflow details expand for the right project even with identical run ids', t => {
  const projects = [{ id: 'alpha' }, { id: 'beta' }]
  const runs = projects.map(({ id }) => ({ project: id, key: id + '/1', id: '1', status: 'running',
    phase: 'backend', platforms: [{ name: id + '-backend', status: 'running' }] }))
  const props = { t: probe.dictFor('en'), projects }
  const tree = render(probe.WorkflowRuns, props, [runs, '12:00', []])
  assert.equal(find(tree, probe.PipelineBar).length, 2)
  assert.equal(classes(tree).has('drawer'), false)
  const rows = find(tree, 'button').filter(row => row.props.className === 'run-toggle')
  assert.equal(rows.length, 2)
  rows[1].props.onClick()
  const expanded = render(probe.WorkflowRuns, props, hookValues)
  assert.equal(classes(find(expanded, 'article')[0]).has('drawer'), false)
  assert.equal(classes(find(expanded, 'article')[1]).has('drawer'), true)
  const drawer = find(expanded, 'div').find(el => el.props.className === 'drawer')
  assert.match(text(drawer), /beta-backend/)
  assert.doesNotMatch(text(drawer), /alpha-backend/)
})

test('workflow stages keep failed backend and pending gate distinct', () => {
  const stages = probe.workflowStages({
    status: 'failed', phase: 'backend', platforms: [{ name: 'other', status: 'failed' }],
  }, t)
  assert.equal(stages.map(row => row.state).join(','), 'done,done,done,fail,pending')
})

test('reported session step is visible in the card and drawer without implying acceptance', () => {
  const props = { t: probe.dictFor({ getSnapshot: () => ({ active: 'zh-CN' }) }), projects: [{ id: 'sample' }] }
  const run = { id: '1', project: 'sample', key: 'sample/1', executor: 'harness', status: 'running',
    platforms: [], phase: 'models', steps: ['新版本支持模型测试', 'Check results'],
    step_progress: { current: 2, total: 2, label: 'Check results' } }
  const tree = render(probe.WorkflowRuns, props, [[run]])
  const button = find(tree, 'button').find(b => b.props.className === 'run-toggle')
  const header = find(button, 'span').find(el => el.props.className === 'run-top')
  assert.ok(classes(header).has('run-step') && classes(header).has('run-more'))
  assert.equal(button.props['aria-expanded'], false)
  assert.match(text(button), /第 2 步（共 2 步）：Check results/)
  assert.match(text(button), /运行中/)
  assert.equal(probe.workflowStages(run, t).map(s => s.state).join(','), 'pending,active')
  button.props.onClick()
  const expanded = render(probe.WorkflowRuns, props, hookValues)
  assert.equal(find(expanded, 'button').find(b => b.props.className === 'run-toggle').props['aria-expanded'], true)
  const drawer = find(expanded, 'div').find(el => el.props.className === 'drawer')
  assert.match(text(drawer), /第 2 步（共 2 步）：Check results/)
  assert.equal(classes(drawer).has('checkpoint-history'), false)
  assert.ok(find(drawer, 'dd').some(el => text(el).trim() === 'Check results'))
  for (const status of ['accepted', 'idle', 'waiting_approval', 'completed', 'failed']) {
    assert.ok(probe.workflowStages({ ...run, status }, t).every(s => s.state !== 'active'))
  }
  const missing = probe.workflowStages({ ...run, step_progress: null }, t)
  assert.ok(missing.every(s => s.state === 'pending'))
})

test('private plugin checkpoint history preserves earlier evidence without showing an unverified retry as done', () => {
  const props = { t, projects: [{ id: 'sample' }] }
  const event = (step, attempt, status) => ({ step, label: 'step' + step, attempt, status, summary: `result ${step}/${attempt}`,
    evidence: `<test ${step}/${attempt}>`, source: status === 'reported' ? 'agent' : 'operator', at: '2026-04-01T12:15:00Z' })
  const run = { id: '1', project: 'sample', key: 'sample/1', executor: 'harness', status: 'completed', platforms: [],
    steps: ['step1', 'step2', 'step3', '环境准备'], checkpoints: [event(1, 1, 'verified'), event(2, 1, 'verified'),
      { ...event(2, 2, 'reported'), source: 'auto', reason: 'No matching result' }, event(3, 1, 'failed')] }
  let tree = render(probe.WorkflowRuns, props, [[run]])
  const buttons = () => find(find(tree, 'div').find(d => d.props.className === 'checkpoint-buttons'), 'button')
  const records = () => find(tree, probe.CheckpointEntry)
  const click = i => { buttons()[i].props.onClick(); tree = render(probe.WorkflowRuns, props, hookValues) }
  assert.equal(probe.workflowStages(run, t).map(s => s.state).join(','), 'done,review,fail,pending')
  assert.equal(buttons().length, 4)
  assert.deepEqual(buttons().map(b => b.props.className), ['chip done','chip review','chip fail','chip skip'])
  const dots = buttons().map(b => find(b, 'span').find(n => n.props.className === 'chip-dot'))
  assert.deepEqual(dots.map(n => text(n).trim()), ['✓','?','✕','4'])
  assert.ok(buttons().every(b => classes(b).has('chip-lbl')))
  for (const [i, button] of buttons().entries()) {
    const links = find(button, 'span').filter(el => el.props.className === 'step-link')
    assert.equal(links.length, i < run.steps.length - 1 ? 1 : 0)
    assert.ok(links.every(el => el.props['aria-hidden']))
    assert.ok(button.props['aria-label'].includes(t.wfStepNumber(i + 1, run.steps.length, run.steps[i])))
  }
  assert.match(src, /\.checkpoint-buttons\{display:flex;align-items:stretch;flex-wrap:nowrap;/)
  assert.match(src, /\.checkpoint-buttons \.step-link\{position:absolute;pointer-events:none;left:50%;top:17px;width:100%;height:2px;background:var\(--line\);\}/)
  assert.ok(buttons().every((b, i) => b.props.type === 'button' && !b.props['aria-expanded'] && text(b).includes(run.steps[i])))
  assert.equal(find(find(tree, 'button').find(b => b.props.className === 'run-toggle'), 'button').length, 1)
  assert.equal(records().length, 0)
  click(1)
  assert.equal(classes(tree).has('drawer'), false)
  assert.ok(buttons()[1].props['aria-expanded'])
  assert.equal(buttons()[1].props.className, 'chip review')
  assert.equal(records().map(r => r.props.c.step).join(','), '2,2')
  assert.equal(find(tree, 'details').length, 1)
  const selectedState = hookValues
  assert.match(text(render(probe.CheckpointEntry, records()[0].props)), /<test 2\/2>/)
  assert.match(text(render(probe.CheckpointEntry, records()[0].props)), /Automatic verification.*Reason: No matching result/)
  const pending = records()[0].props
  assert.match(text(render(probe.CheckpointEntry, { ...pending, c: { ...pending.c, review_method: 'ai' } })), /AI-assisted review.*Reason: No matching result/)
  assert.match(text(render(probe.CheckpointEntry, records()[1].props)), /<test 2\/1>/)
  tree = render(probe.WorkflowRuns, props, selectedState)
  click(2)
  assert.equal(buttons().filter(b => b.props['aria-expanded']).length, 1)
  assert.equal(records().map(r => r.props.c.step).join(','), '3')
  click(3)
  assert.equal(records().length, 0)
  assert.match(text(tree), /No checkpoint recorded for this step/)
  assert.match(text(tree), /env <probe_id> <40-hex commit SHA>.*regression run cannot substitute/)
  click(3)
  assert.equal(classes(tree).has('checkpoint-history'), false)
  assert.equal(probe.workflowStages({ ...run, stale_checkpoint_steps: [1] }, t)[0].state, 'review')
})

test('workflow gate blocks only a transition past the first unverified checkpoint', async () => {
  const base = { session: 'test', executor: 'harness', status: 'waiting_approval', steps: ['Prerequisite', '新版本支持模型测试'] }
  for (const [step,status,blocked] of [[1,'reported',true],[1,'failed',true],[1,'stale',true],[2,'missing',false]]) {
    const run = { ...base, checkpoint_gate: { blocked:true, step, status, label:base.steps[step-1] } }
    const tree = render(probe.RunActions, { run, t }, ['approved scope'])
    assert.match(text(tree), /Verify this step before entering later steps/)
    const confirm = find(tree,'button').find(button => text(button).trim() === t.wfConfirm)
    assert.equal(confirm.props.disabled, blocked)
    assert.equal(find(tree,'button').find(button => text(button).trim() === t.wfOpen).props.disabled, false)
  }
})

test('a blocked run offers recovery from its blocked step in the original session', () => {
  const base = { id: '1', project: 'sample', executor: 'harness', session: 'test', status: 'idle',
    steps: ['Prerequisite', '新版本支持模型测试'],
    checkpoint_gate: { blocked: true, step: 1, status: 'failed', label: 'Prerequisite' } }
  const buttons = run => find(render(probe.RunActions, { run, t }, []), 'button')
  const retry = buttons({ ...base, retry_step: 1 }).find(button => text(button).trim() === t.wfRetry(1))
  assert.ok(retry)
  assert.equal(retry.props.disabled, false)
  assert.equal(buttons(base).some(button => text(button).includes(t.wfRetry(1))), false)
})

test('invalid or absent session reports do not invent a step or hide engine progress', () => {
  const props = { t, projects: [{ id: 'sample' }] }
  const run = { id: '1', project: 'sample', key: 'sample/1', status: 'running', phase: 'backend', platforms: [] }
  const card = row => find(render(probe.WorkflowRuns, props, [[row]]), 'article')[0]
  const report = { current: 1, total: 2, label: 'check' }
  for (const step_progress of [null, undefined, {}, { ...report, current: 0 }, { ...report, current: 3 },
    { ...report, current: '1' }, { ...report, total: 1.5 }, { ...report, label: ' ' }, { ...report, label: 1 },
    { ...report, label: 'other' }, { ...report, total: 3 }]) {
    const result = text(card({ ...run, executor: 'harness', steps: ['check', 'test'], step_progress }))
    assert.match(result, /No step reported yet/)
    assert.doesNotMatch(result, /Step \d+ of/)
  }
  assert.doesNotMatch(text(card({ ...run, executor: 'harness', status: 'failed' })), /No step reported yet/)
  const engine = card(run)
  assert.doesNotMatch(text(engine), /No step reported yet/)
  assert.equal(find(engine, probe.PipelineBar)[0].props.stages[3].state, 'active')
  assert.doesNotMatch(text(card({ ...run, executor: 'flagscale' })), /No step reported yet/)
})
check('no secret in any client URL', !/\$\{BASE\}[^`]*(secret|api_key|password)/.test(src))
