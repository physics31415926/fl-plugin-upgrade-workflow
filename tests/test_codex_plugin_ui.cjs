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
  await ui.change('project', 'sglang')
  await answerStatus(ui)
  const options = await answerRead(ui, '/api/branches', { branch: 'sglang-dev', branches: ['sglang-dev'] })
  assert.equal(options.params.arguments.project, 'sglang')
  const switched = await answerRead(ui, '/api/branch-status', branchData('sglang-dev', 'SGLang CUDA'))
  assert.equal(switched.params.arguments.branch, 'sglang-dev')
  assert.equal(ui.node('project').value, 'sglang')
  await ui.click('tab-devices')
  await answerStatus(ui)
  const devices = await answerRead(ui, '/api/devices', { hosts: [], summary: {}, updated_at: '2026-01-02T03:04:05Z' })
  assert.deepEqual(devices.params.arguments, { action: 'read', path: '/api/devices', project: 'sglang' })
  assert.equal(ui.node('branch-field').hidden, true)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  await answerRead(ui, '/api/workflow-runs', { kinds: ['version_upgrade'], runs: [] })
  const tasks = await answerRead(ui, '/api/adaptation-tasks', { tasks: [
    { title: 'Current task', branch: 'sglang-dev', status: 'running', provider: 'codex' },
    { title: 'Other branch task', branch: 'other', status: 'running' },
  ] })
  assert.equal(tasks.params.arguments.branch, 'sglang-dev')
  assert.match(ui.node('content').textContent, /Current task/)
  assert.doesNotMatch(ui.node('content').textContent, /Other branch task/)
})

test('precision alignment opens a scoped creation form and never issues a launch command', async t => {
  const ui = page(); t.after(() => ui.dispose())
  await bootstrap(ui)
  await ui.click('tab-tasks')
  await answerStatus(ui)
  const read = await answerRead(ui, '/api/workflow-runs', { kinds: ['precision_check'], runs: [{
    kind: 'precision_check', executor: 'flagscale', backend: 'ascend', status: 'idle',
    step: { current: 8, total: 8, label: '精度对齐报告' }, checkpoint: 'reported',
  }] })
  await answerRead(ui, '/api/adaptation-tasks', { tasks: [] })
  assert.equal(read.params.arguments.branch, 'dev')
  assert.equal(read.params.arguments.project, 'vllm')
  await ui.change('workflow-kind', 'precision_check')
  assert.match(ui.node('workflow-runs').textContent, /8\/8 精度对齐报告 · 待复核/)
  await ui.click('new-workflow')
  assert.equal(ui.take('ui/open-link').params.url,
    state.dashboardUrl + 'sessions?project=vllm&kind=precision_check&branch=dev#tab-new-workflow')
  assert(ui.messages.filter(m => m.method === 'tools/call').every(m =>
    ['status', 'read'].includes(m.params.arguments.action)))
  await ui.change('branch', 'next')
  assert.equal(ui.node('new-workflow').disabled, true)
  await answerStatus(ui)
  await answerRead(ui, '/api/workflow-runs', { kinds: ['backend_adapt'], runs: [] })
  await answerRead(ui, '/api/adaptation-tasks', { tasks: [] })
  assert.equal(ui.node('new-workflow').disabled, true)
  assert.match(ui.node('workflow-runs').textContent, /更新并重启/)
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
  await ui.timer(0)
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
  await answerRead(ui, '/api/workflow-runs', { kinds: ['backend_adapt'], runs: [] })
  await answerRead(ui, '/api/adaptation-tasks', { tasks: [] })
  await ui.click('open-management')
  assert.equal(ui.take('ui/open-link').params.url, state.dashboardUrl + 'sessions?project=sglang')
  assert.equal(ui.node('tab-tasks').className, 'current')
})
