/* Run the packaged page's actual script against a deterministic host/DOM. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')

const pluginRoot = path.join(__dirname, '..', 'integrations', 'codex-plugin')
const version = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8')).version
const html = fs.readFileSync(path.join(pluginRoot, 'ui', 'workbench.html'), 'utf8').replaceAll('__FL_PLUGIN_VERSION__', version)
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).join('\n')
const plain = value => JSON.parse(JSON.stringify(value))
const state = { configured: true, configReason: null, running: true, managed: false, adopted: true, dashboardUrl: 'http://127.0.0.1:8766/' }
const projects = [{ id: 'vllm', label: 'vLLM-Plugin-FL', default_branch: 'dev' }, { id: 'sglang', label: 'SGLang-Plugin-FL', default_branch: 'sglang-dev' }]
const branchData = (branch = 'dev', label = 'CUDA fixture', collection = {}) => ({
  branch, observed_at: '2026-01-02T03:04:05Z', head: 'a'.repeat(40),
  collection: { has_snapshot: true, refreshing: false, stale: false, ...collection },
  backends: [{ id: 'cuda', label, pr: { number: 1, state: 'closed', merged: true, url: 'https://github.com/example/repo/pull/1' },
    ci: { status: 'passed' }, acceptance: { status: 'partial' }, gate: { status: 'missing', passed: 0, total: 2 } }],
})

function page() {
  const ids = new Map(), listeners = new Map(), timers = new Map(), messages = [], taken = new Set()
  let nextTimer = 1
  class Node {
    constructor(tag, text = '', type = 1) {
      this.tagName = tag.toUpperCase(); this.nodeType = type; this.children = []; this.parentNode = null
      this._text = text; this._id = ''; this._value = ''; this.dataset = {}; this.attributes = {}
      this.events = new Map(); this.disabled = false; this.hidden = false; this.selected = false
      this.style = { values: {}, setProperty(name, value) { this.values[name] = value } }
    }
    set id(value) { this._id = value; ids.set(value, this) }
    get id() { return this._id }
    set textContent(value) { this._text = String(value); this.children = [] }
    get textContent() { return this._text + this.children.map(child => child.textContent).join('') }
    set value(value) {
      this._value = String(value)
      if (this.tagName === 'SELECT') for (const option of this.children) option.selected = option.value === this._value
    }
    get value() {
      if (this.tagName === 'SELECT') return this.children.find(option => option.selected)?.value ?? this.children[0]?.value ?? ''
      return this._value
    }
    get lastChild() { return this.children.at(-1) }
    append(...nodes) { for (const node of nodes) { const child = typeof node === 'object' ? node : new Node('#text', String(node), 3); child.parentNode = this; this.children.push(child) } }
    prepend(...nodes) { const previous = this.children; this.children = []; this.append(...nodes); this.children.push(...previous) }
    replaceChildren(...nodes) { this._text = ''; this.children = []; this.append(...nodes) }
    setAttribute(name, value) { this.attributes[name] = String(value) }
    getAttribute(name) { return this.attributes[name] ?? null }
    addEventListener(name, handler) { const list = this.events.get(name) || []; list.push(handler); this.events.set(name, list) }
    emit(name, extra = {}) { for (const handler of this.events.get(name) || []) handler({ target: this, preventDefault() {}, ...extra }) }
    click() { if (!this.disabled) this.emit('click') }
    focus() { document.activeElement = this }
    getBoundingClientRect() { return { height: 600, width: 1000 } }
  }
  const document = {
    hidden: false, activeElement: null, documentElement: new Node('html'),
    getElementById(id) { return ids.get(id) || null },
    createElement(tag) { return new Node(tag) }, createTextNode(text) { return new Node('#text', String(text), 3) },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-tab]')
      return [...ids.values()].filter(node => node.dataset.tab)
    },
    addEventListener(name, handler) { const list = listeners.get(`document:${name}`) || []; list.push(handler); listeners.set(`document:${name}`, list) },
  }
  document.documentElement.clientWidth = 1000
  for (const match of html.slice(0, html.indexOf('<script')).matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)) {
    const id = /\bid="([^"]+)"/.exec(match[2])?.[1]
    if (!id) continue
    const node = new Node(match[1]); node.id = id
    const tab = /\bdata-tab="([^"]+)"/.exec(match[2])?.[1]
    if (tab) node.dataset.tab = tab
    node.hidden = /(?:^|\s)hidden(?:=""|\s|$)/.test(match[2])
    node.disabled = /(?:^|\s)disabled(?:=""|\s|$)/.test(match[2])
  }
  const host = { postMessage(message) { messages.push(plain(message)) } }
  const window = {
    parent: host,
    addEventListener(name, handler) { const list = listeners.get(name) || []; list.push(handler); listeners.set(name, list) },
    removeEventListener(name, handler) { listeners.set(name, (listeners.get(name) || []).filter(item => item !== handler)) },
  }
  const context = vm.createContext({ window, document, URL, console, Intl, Date,
    setTimeout(fn, delay) { const id = nextTimer++; timers.set(id, { fn, delay, frame: false }); return id },
    clearTimeout(id) { timers.delete(id) },
    requestAnimationFrame(fn) { const id = nextTimer++; timers.set(id, { fn, delay: 16, frame: true }); return id },
    cancelAnimationFrame(id) { timers.delete(id) },
    fetch() { throw new Error('UI must not fetch the dashboard directly') },
    XMLHttpRequest() { throw new Error('UI must not use an HTTP bypass') },
    WebSocket() { throw new Error('UI must not use a socket bypass') },
  })
  async function settle() { for (let i = 0; i < 25; i++) await Promise.resolve() }
  function emit(data, source = host) { for (const handler of listeners.get('message') || []) handler({ source, data }) }
  async function answer(request, result) { emit({ jsonrpc: '2.0', id: request.id, result }); await settle() }
  function take(method, predicate = () => true) {
    const request = messages.find(message => message.id !== undefined && !taken.has(message.id) && message.method === method && predicate(message))
    assert(request, `Expected ${method}; pending messages: ${JSON.stringify(messages.filter(message => message.id !== undefined && !taken.has(message.id)))}`)
    taken.add(request.id); return request
  }
  function tool(name, args = {}) {
    return take('tools/call', message => message.params.name === name && Object.entries(args).every(([key, value]) => message.params.arguments[key] === value))
  }
  async function answerTool(request, value) { await answer(request, { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }], isError: value.ok === false }) }
  async function timer(delay) {
    const entry = [...timers.entries()].find(([, value]) => !value.frame && value.delay === delay)
    assert(entry, `Expected a polling timer at ${delay}ms`)
    timers.delete(entry[0]); entry[1].fn(); await settle()
  }
  vm.runInContext(script, context, { filename: 'workbench.html' })
  return {
    document, window, host, messages, timers, take, tool, answer, answerTool, emit, settle, timer,
    node(id) { const node = document.getElementById(id); assert(node, `Missing node ${id}`); return node },
    async change(id, value) { const node = document.getElementById(id); node.value = value; node.emit('change'); await settle() },
    async click(id) { document.getElementById(id).click(); await settle() },
    dispose() { emit({ jsonrpc: '2.0', id: 'test-teardown', method: 'ui/resource-teardown', params: {} }) },
  }
}

async function initialize(page) {
  const request = page.take('ui/initialize')
  assert.equal(request.params.appInfo.version, version)
  await page.answer(request, { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } })
  assert(page.messages.some(message => message.method === 'ui/notifications/initialized'))
}

async function answerStatus(page) { await page.answerTool(page.tool('fl_upgrade_dashboard', { action: 'status' }), state) }
async function answerRead(page, pathname, body) {
  const request = page.tool('fl_upgrade_dashboard', { action: 'read', path: pathname })
  await page.answerTool(request, { ok: true, status: 200, summarized: true, body })
  return request
}
async function answerWorkspace(page, path, first, second = { runs: [], sessions: [] }) {
  for (const [index, project] of projects.entries()) {
    const request = page.tool('fl_upgrade_dashboard', { action: 'read', path, project: project.id })
    assert.equal(request.params.arguments.branch, undefined)
    await page.answerTool(request, { ok: true, body: index ? second : first })
  }
}
async function bootstrap(page, data = branchData()) {
  await initialize(page)
  await answerStatus(page)
  await answerRead(page, '/api/projects', { projects, default_project: 'vllm' })
  await answerRead(page, '/api/branches', { branch: 'dev', branches: ['dev', 'next'] })
  const last = page.tool('fl_upgrade_dashboard', { action: 'read', path: '/api/branch-status' })
  await page.answerTool(last, { ok: true, status: 200, summarized: true, body: data })
  return last
}

test('only the parent host can initialize the page or provide bootstrap data', async t => {
  const ui = page(); t.after(() => ui.dispose())
  const init = ui.take('ui/initialize')
  assert.equal(ui.messages.filter(message => message.method === 'tools/call').length, 0)
  ui.emit({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: '2026-01-26' } }, {})
  ui.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { state, projects } } }, {})
  await ui.settle()
  assert.equal(ui.messages.filter(message => message.method === 'tools/call').length, 0)
  assert.equal(ui.node('filters').hidden, true)
  await ui.answer(init, { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } })
  assert.equal(ui.document.documentElement.dataset.theme, 'dark')
  assert(ui.tool('fl_upgrade_dashboard', { action: 'status' }))
  assert.equal(ui.node('connection-notice').hidden, true)
})

test('the parent entrypoint result supplies initial projects without a duplicate metadata read', async t => {
  const ui = page(); t.after(() => ui.dispose())
  ui.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {
    structuredContent: { state, projects }, content: [{ type: 'text', text: JSON.stringify({ state, projects }) }],
  } })
  await ui.settle()
  assert.equal(ui.messages.filter(message => message.method === 'tools/call').length, 0)
  await initialize(ui)
  await answerStatus(ui)
  await answerRead(ui, '/api/branches', { branch: 'dev', branches: ['dev', 'next'] })
  await answerRead(ui, '/api/branch-status', branchData())
  assert.match(ui.node('content').textContent, /CUDA fixture/)
  assert.equal(ui.messages.some(message => message.method === 'tools/call' && message.params.arguments.path === '/api/projects'), false)
})

test('project, branch and tab changes query the selected scope through host tools', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  assert.match(ui.node('content').textContent, /CUDA fixture/)
  await ui.change('branch', 'next')
  await answerStatus(ui)
  const branch = await answerRead(ui, '/api/branch-status', branchData('next', 'CUDA next'))
  assert.deepEqual(branch.params.arguments, { action: 'read', path: '/api/branch-status', project: 'vllm', branch: 'next' })
  await ui.click('tab-sglang')
  await answerStatus(ui)
  const options = await answerRead(ui, '/api/branches', { branch: 'sglang-dev', branches: ['sglang-dev'] })
  assert.equal(options.params.arguments.project, 'sglang')
  const switched = await answerRead(ui, '/api/branch-status', branchData('sglang-dev', 'SGLang CUDA'))
  assert.equal(switched.params.arguments.branch, 'sglang-dev')
  assert.equal(ui.node('tab-sglang').className, 'current')
  assert.doesNotMatch(html, /<select[^>]+(?:id="project"|aria-label="项目")/)
  await ui.click('tab-devices')
  await answerStatus(ui)
  const devices = await answerRead(ui, '/api/devices', { hosts: [], summary: {}, updated_at: '2026-01-02T03:04:05Z' })
  assert.deepEqual(devices.params.arguments, { action: 'read', path: '/api/devices', project: 'sglang' })
  assert.equal(ui.node('filters').hidden, true)
  assert.equal(ui.node('branch-field').hidden, true)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { kinds: ['version_upgrade'], runs: [] })
  assert.match(ui.node('workflow-runs').textContent, /暂无工作流/)
  assert.equal(ui.messages.some(m => m.params?.arguments?.path === '/api/adaptation-tasks'), false)
  await ui.click('tab-sglang')
  await answerStatus(ui)
  await answerRead(ui, '/api/branch-status', branchData('sglang-dev'))
  await ui.click('view-tasks')
  assert.equal(ui.node('panel-workflow').hidden, true)
  await answerStatus(ui)
  const tasks = await answerRead(ui, '/api/adaptation-tasks', { tasks: [
    { title: 'Current task', branch: 'sglang-dev', status: 'running', provider: 'codex' },
    { title: 'Other branch task', branch: 'other', status: 'running' },
  ] })
  assert.equal(tasks.params.arguments.branch, 'sglang-dev')
  assert.match(ui.node('content').textContent, /Current task/)
  assert.doesNotMatch(ui.node('content').textContent, /Other branch task/)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { kinds: ['version_upgrade'], runs: [] })
  assert.equal(ui.node('panel-workflow').hidden, false)
  assert.doesNotMatch(ui.node('content').textContent, /Current task/)
})

test('polling removes archived runs, clears failed snapshots and shows restored runs', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  const runs = [{ kind: 'version_upgrade', executor: 'harness', backend: 'fixture', status: 'completed' }]
  for (const [index, current] of [runs, [], runs, null, runs].entries()) {
    if (index) await ui.timer(10000)
    await answerStatus(ui)
    if (current) {
      await answerWorkspace(ui, '/api/workflow-runs', { kinds: ['version_upgrade'], runs: current })
    } else {
      const request = ui.tool('fl_upgrade_dashboard', { path: '/api/workflow-runs' })
      await answerRead(ui, '/api/workflow-runs', { runs: [] })
      await ui.answerTool(request, { ok: false, error: 'Listing unavailable' })
      assert.match(ui.node('content').textContent, /Listing unavailable/)
      assert.equal(ui.node('new-workflow').disabled, true)
    }
    assert.equal(ui.node('workflow-runs').textContent.includes('fixture'), current === runs)
  }
})

test('precision alignment opens a scoped creation form and never issues a launch command', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { kinds: ['precision_check'], runs: [{
    kind: 'precision_check', executor: 'flagscale', backend: 'ascend', status: 'idle',
    step: { current: 8, total: 8, label: '精度对齐报告' }, checkpoint: 'reported',
  }] })
  assert.equal(ui.node('filters').hidden, true)
  assert.match(ui.node('workflow-runs').textContent, /8\/8 精度对齐报告 · 待复核/)
  assert.match(ui.node('workflow-runs').textContent, /步骤概览.*运行总数/)
  await ui.click('tab-new-workflow')
  await answerStatus(ui)
  await answerRead(ui, '/api/workflow-runs', { kinds: ['precision_check'], runs: [] })
  assert.equal(ui.node('panel-new-workflow').hidden, false)
  assert.equal(ui.node('panel-workflow').hidden, true)
  await answerRead(ui, '/api/branch-status', { branch: 'dev', backends: [{ id: 'ascend' }] })
  await ui.change('workflow-kind', 'precision_check')
  await ui.click('new-workflow')
  assert.equal(ui.take('ui/open-link').params.url,
    state.dashboardUrl + 'sessions?project=vllm&kind=precision_check&branch=dev#tab-new-workflow')
  assert(ui.messages.filter(m => m.method === 'tools/call').every(m =>
    ['status', 'read'].includes(m.params.arguments.action)))
  assert.match(ui.node('workflow-plan').textContent, /8 步.*infer-precision-check.*精度对齐报告/)
  assert.match(ui.node('workflow-support').textContent, /模型与修订.*原生基线.*测试用例.*验收阈值/)
  assert.equal(ui.node('branch-label').textContent, '待测分支')
  await ui.change('workflow-backend', 'ascend')
  await ui.change('workflow-executor', 'flagscale')
  assert.match(ui.node('workflow-plan').textContent, /FlagScale · ascend/)
  await ui.click('new-workflow')
  assert.equal(ui.take('ui/open-link').params.url,
    state.dashboardUrl + 'sessions?project=vllm&kind=precision_check&branch=dev&backend=ascend&executor=flagscale#tab-new-workflow')
  await ui.change('branch', 'next')
  assert.equal(ui.node('new-workflow').disabled, true)
  await answerStatus(ui)
  await answerRead(ui, '/api/workflow-runs', { kinds: ['backend_adapt'], runs: [] })
  assert.equal(ui.node('new-workflow').disabled, true)
  assert.match(ui.node('workflow-support').textContent, /更新并重启/)
})

test('stale evidence and read failures remain visible while cached data is retained', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui, branchData('dev', 'Cached CUDA', { stale: true }))
  assert.match(ui.node('content').textContent, /过期/)
  assert.match(ui.node('content').textContent, /Cached CUDA/)
  await ui.click('reload')
  await answerStatus(ui)
  await answerRead(ui, '/api/projects', { projects, default_project: 'vllm' })
  await answerRead(ui, '/api/branches', { branch: 'dev', branches: ['dev', 'next'] })
  const failing = ui.tool('fl_upgrade_dashboard', { action: 'read', path: '/api/branch-status' })
  await ui.answerTool(failing, { ok: false, error: 'Fixture collector unavailable' })
  assert.match(ui.node('content').textContent, /Fixture collector unavailable/)
  assert.match(ui.node('content').textContent, /Cached CUDA/)
  assert.match(ui.node('content').textContent, /过期/)
})

test('background collection still identifies the displayed snapshot as stale cache', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui, branchData('dev', 'Cached CUDA', { stale: true, refreshing: true }))
  const content = ui.node('content').textContent
  assert.match(content, /Cached CUDA/)
  assert.match(content, /后台/)
  assert.match(content, /(?:过期.*缓存|缓存.*过期)/)
  assert.equal(ui.node('collect').disabled, true)
})

test('a partly available device uses a capacity label rather than an acceptance verdict', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-devices')
  await answerStatus(ui)
  await answerRead(ui, '/api/devices', {
    updated_at: '2026-01-02T03:04:05Z', refreshing: false,
    hosts: [{ id: 'node-1', label: 'GPU fixture', backend: 'cuda', verdict: 'partial', stale: false,
      accel: { card_name: 'Test GPU', total: 2, free: 1, busy: 1, unknown: 0 } }],
  })
  assert.match(ui.node('content').textContent, /部分可用/)
  assert.doesNotMatch(ui.node('content').textContent, /部分通过/)
})

test('a late response for the old branch cannot replace the newly selected scope', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('reload')
  await answerStatus(ui)
  await answerRead(ui, '/api/projects', { projects, default_project: 'vllm' })
  await answerRead(ui, '/api/branches', { branch: 'dev', branches: ['dev', 'next'] })
  const old = ui.tool('fl_upgrade_dashboard', { action: 'read', path: '/api/branch-status' })
  await ui.change('branch', 'next')
  await ui.answerTool(old, { ok: true, body: branchData('dev', 'OLD RESPONSE') })
  assert.doesNotMatch(ui.node('content').textContent, /OLD RESPONSE/)
  await answerStatus(ui)
  const fresh = await answerRead(ui, '/api/branch-status', branchData('next', 'NEW RESPONSE'))
  assert.equal(fresh.params.arguments.branch, 'next')
  assert.match(ui.node('content').textContent, /NEW RESPONSE/)
  assert.doesNotMatch(ui.node('content').textContent, /OLD RESPONSE/)
})

test('manual branch collection acknowledges immediately and polls until completion', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('collect')
  const refresh = ui.tool('fl_upgrade_refresh')
  assert.deepEqual(refresh.params.arguments, { target: 'branch', project: 'vllm', branch: 'dev' })
  await ui.answerTool(refresh, { ok: true, status: 200, body: { collection: { refreshing: true } } })
  await answerStatus(ui)
  await answerRead(ui, '/api/branch-status', branchData('dev', 'Collecting CUDA', { refreshing: true }))
  assert.equal(ui.node('collect').disabled, true)
  assert.match(ui.node('action-notice').textContent, /后台/)
  await ui.timer(3000)
  await answerStatus(ui)
  await answerRead(ui, '/api/branch-status', branchData('dev', 'Fresh CUDA'))
  assert.equal(ui.node('collect').disabled, false)
  assert.match(ui.node('action-notice').textContent, /结束/)
  assert.match(ui.node('content').textContent, /Fresh CUDA/)
  assert(ui.messages.filter(message => message.method === 'tools/call').every(message =>
    ['fl_upgrade_dashboard', 'fl_upgrade_refresh'].includes(message.params.name)))
})

test('device collection honours a throttled acknowledgement without claiming it started', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-devices')
  await answerStatus(ui)
  await answerRead(ui, '/api/devices', { hosts: [], updated_at: '2026-01-02T03:04:05Z', refreshing: false })
  await ui.click('collect')
  const refresh = ui.tool('fl_upgrade_refresh')
  assert.deepEqual(refresh.params.arguments, { target: 'devices', project: 'vllm' })
  await ui.answerTool(refresh, { ok: true, status: 200, body: { throttled: true, refreshing: false, accepted: false } })
  await answerStatus(ui)
  await answerRead(ui, '/api/devices', { hosts: [], updated_at: '2026-01-02T03:04:05Z', refreshing: false })
  assert.equal(ui.node('collect').disabled, false)
  assert.match(ui.node('action-notice').textContent, /频繁/)
  assert.doesNotMatch(ui.node('action-notice').textContent, /正在采集/)
})

test('the offline MCP app packages the current React topbar', async () => {
  const { codexTopbar } = await import('../web/sync-codex-topbar.mjs')
  assert(html.replaceAll('\r\n', '\n').includes(await codexTopbar()), 'regenerate the shared header with npm run build in web/')
  assert.equal(html.match(/class="topbar"/g)?.length, 1)
  assert.deepEqual([...html.matchAll(/data-tab="([^"]+)"/g)].map(match => match[1]), ['devices', 'tasks', 'vllm', 'sglang'])
  assert.doesNotMatch(html, /dashboard\.invalid/)
})

test('navigation highlights the selected scope and opens its full management view', async t => {
  const ui = page()
  t.after(() => ui.dispose())
  await bootstrap(ui)
  assert.equal(ui.node('tab-vllm').getAttribute('aria-current'), 'page')
  await ui.click('tab-sglang')
  await answerStatus(ui)
  await answerRead(ui, '/api/branches', { branch: 'sglang-dev', branches: ['sglang-dev'] })
  const switched = await answerRead(ui, '/api/branch-status', branchData('sglang-dev'))
  assert.equal(switched.params.arguments.project, 'sglang')
  assert.equal(ui.node('tab-sglang').className, 'current')
  assert.equal(ui.node('tab-vllm').className, '')
  await ui.click('open-management')
  assert.equal(ui.take('ui/open-link').params.url, state.dashboardUrl + 'sglang?project=sglang&branch=sglang-dev')
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { kinds: ['backend_adapt'], runs: [] })
  await ui.click('open-management')
  assert.equal(ui.take('ui/open-link').params.url, state.dashboardUrl + 'sessions')
  assert.equal(ui.node('tab-tasks').className, 'current')
})

test('FlagScale spans all projects and late responses cannot replace runs', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { runs: [], kinds: ['version_upgrade'] })
  await ui.click('tab-flagscale')
  assert.equal(ui.node('tab-flagscale').getAttribute('aria-selected'), 'true')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/flagscale-sessions', { sessions: [{ title: 'FlagScale fixture' }] },
    { sessions: [{ title: 'Another session', branch: 'other' }] })
  assert.equal(ui.node('filters').hidden, true)
  assert.match(ui.node('panel-flagscale').textContent, /Another session.*SGLang-Plugin-FL.*other/)
  assert.match(ui.node('panel-flagscale').textContent, /FlagScale fixture/)
  await ui.timer(10000)
  await answerStatus(ui)
  const slow = ui.tool('fl_upgrade_dashboard', { path: '/api/flagscale-sessions' })
  await answerRead(ui, '/api/flagscale-sessions', { sessions: [] })
  await ui.click('tab-workflow')
  await answerStatus(ui)
  await answerWorkspace(ui, '/api/workflow-runs', { runs: [], kinds: ['version_upgrade'] })
  await ui.answerTool(slow, { ok: true, body: { sessions: [{ title: 'old' }] } })
  assert.match(ui.node('workflow-runs').textContent, /暂无工作流/)
  assert.equal(ui.node('panel-flagscale').textContent, '')
})

test('updates are manual and retryable even without a running dashboard', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await initialize(ui)
  await ui.answerTool(ui.tool('fl_upgrade_dashboard'), { ...state, running: false })
  assert.equal(ui.messages.some(m => m.params?.name === 'fl_upgrade_maintenance'), false)
  for (const [result, label] of [
    [{ ok: false, error: 'rate-limited' }, /请求受限/],
    [{ ok: true, installed: version, latest: version, newer: false }, /暂无更新/],
    [{ ok: true, installed: version, latest: '1.0.0', newer: true }, /可更新到 v1.0.0.*下载 Codex/],
  ]) {
    await ui.click('check-update')
    assert.equal(ui.node('check-update').disabled, true)
    await ui.answerTool(ui.tool('fl_upgrade_maintenance', { action: 'check_update' }), result)
    assert.match(ui.node('update-info').textContent, label)
    assert.equal(ui.node('update-info').hidden, false)
  }
})

test('the update button needs an explicit click and the app reports rollback or restart', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  for (const ok of [false, true]) {
    await ui.click('check-update')
    await ui.answerTool(ui.tool('fl_upgrade_maintenance', { action: 'check_update' }), {
      ok: true, installed: version, latest: '2.0.0', digest: 'sha256:' + 'a'.repeat(64), newer: true,
    })
    assert.match(ui.node('update-info').textContent, /更新到 v2.0.0/)
    assert.doesNotMatch(ui.node('update-info').textContent, /下载/)
    const count = ui.messages.length
    await ui.click('install-update')
    assert.equal(ui.node('reload-ui').disabled, true)
    const request = ui.tool('fl_upgrade_install_update')
    assert.deepEqual(request.params.arguments, { version: '2.0.0' })
    assert.equal(ui.messages[count].id, request.id)
    await ui.answerTool(request, ok ? { ok: true, installed: '2.0.0', restartRequired: true } : { ok: false, error: 'restored' })
    assert.match(ui.node('update-info').textContent, ok ? /已安装 v2.0.0.*重新打开 Codex/ : /已恢复原版本/)
    assert.equal(ui.node('check-update').disabled, ok)
  }
})

test('a failed automatic reload keeps the installed version and allows retry without reinstalling', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('check-update')
  await ui.answerTool(ui.tool('fl_upgrade_maintenance', { action: 'check_update' }), {
    ok: true, installed: version, latest: '2.0.0', digest: 'sha256:' + 'a'.repeat(64), newer: true,
  })
  await ui.click('install-update')
  await ui.answerTool(ui.tool('fl_upgrade_install_update'), { ok: true, installed: '2.0.0', restartRequired: false })
  await ui.answerTool(ui.tool('fl_upgrade_maintenance', { action: 'reload' }), { ok: true, installed: version })
  assert.match(ui.node('action-notice').textContent, /版本不一致/)
  assert.match(ui.node('update-info').textContent, /已安装 v2.0.0.*重载/)
  assert.equal(ui.node('reload-ui').disabled, false)
  assert.equal(ui.node('check-update').disabled, true)
  await ui.click('reload-ui')
  ui.tool('fl_upgrade_maintenance', { action: 'reload' })
  assert.equal(ui.messages.filter(m => m.params?.name === 'fl_upgrade_install_update').length, 1)
})

test('reload rejects ordinary tool text and leaves the current view usable', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('reload-ui')
  await ui.answerTool(ui.tool('fl_upgrade_maintenance', { action: 'reload' }), { ok: true, text: html })
  assert.match(ui.node('action-notice').textContent, /重载失败/)
  assert.match(ui.node('content').textContent, /CUDA fixture/)
  assert.equal(ui.node('reload-ui').disabled, false)
})

test('reloading mounts the installed resource and keeps one host connection and the selected scope', async t => {
  const { JSDOM } = require('node:module').createRequire(path.resolve(__dirname, '../web/package.json'))('jsdom')
  const calls = []
  const data = {
    '/api/projects': { projects, default_project: 'vllm' },
    '/api/branches': { branch: 'dev', branches: ['dev', 'next'] },
    '/api/branch-status': branchData(),
    '/api/workflow-runs': { runs: [], kinds: ['precision_check'] },
  }
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      const host = { postMessage(message) {
        if (!message.id) return
        calls.push(message)
        const args = message.params.arguments
        let result
        if (message.method === 'ui/initialize') result = { protocolVersion: '2026-01-26' }
        else if (args.action === 'check_update') result = { structuredContent: {
          ok: true, installed: version, latest: '8.12.0', newer: true, digest: 'sha256:' + 'a'.repeat(64),
        } }
        else if (message.params.name === 'fl_upgrade_install_update') result = {
          structuredContent: { ok: true, installed: '8.12.0', restartRequired: false },
        }
        else if (args.action === 'reload') result = {
          structuredContent: { ok: true, installed: '8.12.0', restartRequired: false },
          _meta: { workbench: {
            uri: 'ui://fl-workflow/workbench-8.12.0.html', mimeType: 'text/html;profile=mcp-app',
            text: html.replaceAll(version, '8.12.0').replace('打开配置表单', '新版配置表单'),
          } },
        }
        else result = { structuredContent: args.action === 'status' ? state : { ok: true, body: data[args.path] } }
        queueMicrotask(() => window.dispatchEvent(new window.MessageEvent('message', {
          source: host, data: { jsonrpc: '2.0', id: message.id, result },
        })))
      } }
      Object.defineProperty(window, 'parent', { value: host })
    },
  })
  t.after(() => dom.window.close())
  const node = id => dom.window.document.getElementById(id)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  node('tab-tasks').click()
  await settle()
  node('tab-new-workflow').click()
  await settle()
  for (const [id, value] of [['branch', 'next'], ['workflow-kind', 'precision_check']]) {
    node(id).value = value
    node(id).dispatchEvent(new dom.window.Event('change'))
    await settle()
  }
  node('check-update').click()
  await settle()
  for (const action of ['install-update', 'reload-ui']) {
    node(action).click()
    await settle()
    assert.match(node('new-workflow').textContent, /新版配置表单/)
    assert.equal(node('new-workflow').disabled, false)
    assert.equal(node('panel-new-workflow').hidden, false)
    assert.equal(node('branch').value, 'next')
    assert.equal(node('workflow-kind').value, 'precision_check')
    assert.match(node('action-notice').textContent, action === 'install-update' ? /已更新到 v8\.12\.0/ : /页面已重载/)
    assert.equal(node('check-update').disabled, false)
    assert.equal(node('reload-ui').disabled, false)
  }
  assert.equal(calls.filter(m => m.method === 'ui/initialize').length, 1)
  assert.equal(new Set(calls.map(m => m.id)).size, calls.length)
})

test('attention filter uses the blocking step, not a completed session or an active missing step', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  const run = { kind: 'precision_check', executor: 'flagscale', step: { current: 8, total: 8, label: '精度对齐报告' } }
  await answerWorkspace(ui, '/api/workflow-runs',
    { runs: [{ ...run, branch: 'review', status: 'completed', checkpoint: 'reported' }] },
    { runs: [{ ...run, branch: 'active', status: 'accepted', checkpoint: 'missing' }] })
  const body = () => ui.node('workflow-runs').textContent
  assert.match(body(), /0已通过.*1待处理/)
  assert.match(body(), /已接收/)
  assert.doesNotMatch(body(), /已验收/)
  const count = ui.messages.length
  await ui.click('workflow-attention')
  assert.match(body(), /review.*人工复核精度报告/)
  assert.doesNotMatch(body(), /active/)
  await ui.click('workflow-attention')
  assert.match(body(), /active/)
  assert.equal(ui.messages.length, count)
})

test('run cards identify each project and only creation offers project buttons', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  const run = { kind: 'precision_check', executor: 'harness', status: 'running' }
  await answerWorkspace(ui, '/api/workflow-runs', { runs: [{ ...run, branch: 'next' }] },
    { runs: [{ ...run, branch: 'sglang-other' }] })
  assert.equal(ui.node('filters').hidden, true)
  assert.match(ui.node('workflow-runs').textContent, /vLLM-Plugin-FL.*next.*SGLang-Plugin-FL.*sglang-other/)
  await ui.click('tab-new-workflow')
  await answerStatus(ui)
  await answerRead(ui, '/api/workflow-runs', { kinds: ['precision_check'], runs: [] })
  assert.equal(ui.node('workflow-picker').hidden, false)
  const buttons = ui.node('workflow-projects').children
  assert.deepEqual(buttons.map(button => button.tagName), ['BUTTON', 'BUTTON'])
  buttons[1].click()
  await ui.settle()
  assert.equal(ui.node('new-workflow').disabled, true)
  await answerStatus(ui)
  const query = await answerRead(ui, '/api/branches', { branch: 'target', branches: ['target'] })
  assert.equal(query.params.arguments.project, 'sglang')
  const request = await answerRead(ui, '/api/workflow-runs', { kinds: ['precision_check'], runs: [] })
  assert.equal(request.params.arguments.branch, 'target')
  await ui.change('workflow-kind', 'precision_check')
  await ui.click('new-workflow')
  assert.equal(ui.take('ui/open-link').params.url,
    state.dashboardUrl + 'sessions?project=sglang&kind=precision_check&branch=target#tab-new-workflow')
})
