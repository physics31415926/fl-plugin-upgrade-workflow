/* Exercise the installed, self-contained plugin through its public MCP wire. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const { test, before, after } = require('node:test')

const repo = path.resolve(__dirname, '..')
const scratchRoot = path.resolve(process.env.TMPDIR || os.tmpdir())
let temporary, checkout, installed, fake, client, port
const requests = []
let reply = () => ({ status: 200, body: {} })

function connectMcp(env = {}, pluginRoot = installed) {
  // Match the host loader: only a relative cwd is rooted at the plugin. Args
  // remain literal, so an unsupported ${PLUGIN_ROOT} argument fails this test.
  const declaration = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.mcp.json'), 'utf8')).mcpServers.fl_upgrade_workflow
  const cwd = declaration.cwd === undefined ? temporary : path.resolve(pluginRoot, declaration.cwd)
  const child = spawn(declaration.command, declaration.args || [], {
    cwd,
    windowsHide: true,
    env: { ...process.env, ...declaration.env, FL_WORKFLOW_REPO: checkout, FL_WORKFLOW_PORT: String(port),
      FL_WORKFLOW_PROJECTS_CONFIG: path.join(checkout, 'runs', 'configured', 'projects.json'), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let nextId = 1, stderr = ''
  const waiting = new Map()
  const unexpected = [], unexpectedWaiters = []
  child.stdin.on('error', () => { /* the process exit handler rejects pending requests */ })
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000) })
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', line => {
    let message
    try { message = JSON.parse(line) } catch {
      for (const pending of waiting.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`Non-JSON MCP stdout: ${line}`))
      }
      waiting.clear()
      return
    }
    const pending = waiting.get(message.id)
    if (pending) {
      waiting.delete(message.id)
      clearTimeout(pending.timer)
      pending.resolve(message)
    } else {
      const observer = unexpectedWaiters.shift()
      if (observer) { clearTimeout(observer.timer); observer.resolve(message) }
      else unexpected.push(message)
    }
  })
  child.on('exit', (code, signal) => {
    for (const pending of waiting.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`MCP exited (${code ?? signal}): ${stderr}`))
    }
    waiting.clear()
  })
  child.on('error', error => {
    for (const pending of waiting.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    waiting.clear()
  })
  return {
    child,
    request(method, params, timeout = 20000, fragmentAt) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(new Error(`Timed out waiting for ${method}; stderr: ${stderr}`))
        }, timeout)
        waiting.set(id, { resolve, reject, timer })
        const frame = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        if (fragmentAt === undefined) child.stdin.write(frame)
        else {
          const at = typeof fragmentAt === 'function' ? fragmentAt(frame) : fragmentAt
          child.stdin.write(frame.subarray(0, at))
          setTimeout(() => child.stdin.write(frame.subarray(at)), 15)
        }
      })
    },
    raw(data) { child.stdin.write(data) },
    nextUnexpected() {
      if (unexpected.length) return Promise.resolve(unexpected.shift())
      return new Promise((resolve, reject) => {
        const observer = { resolve, timer: setTimeout(() => {
          const at = unexpectedWaiters.indexOf(observer)
          if (at >= 0) unexpectedWaiters.splice(at, 1)
          reject(new Error('Timed out waiting for an unsolicited MCP error'))
        }, 10000) }
        unexpectedWaiters.push(observer)
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 3000)
      await exited
      clearTimeout(timer)
      lines.close()
    },
  }
}

async function initialize(connection) {
  const response = await connection.request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'fl-workflow-test', version: '1.0.0' },
  })
  assert.equal(response.jsonrpc, '2.0')
  assert.equal(typeof response.result?.protocolVersion, 'string')
  assert.equal(typeof response.result?.serverInfo?.name, 'string')
  const manifest = JSON.parse(fs.readFileSync(path.join(installed, '.codex-plugin', 'plugin.json'), 'utf8'))
  assert.equal(response.result.serverInfo.version, manifest.version, 'handshake reports the installed plugin version')
  assert(response.result?.capabilities?.tools)
  assert(response.result?.capabilities?.resources)
  connection.notify('notifications/initialized', {})
  return response.result
}

function toolValue(response) {
  if (response.error) return { error: response.error.message }
  assert(Array.isArray(response.result?.content), 'MCP tool must return content blocks')
  const block = response.result.content.find(item => item.type === 'text')
  assert(block && typeof block.text === 'string', 'MCP tool must return text')
  let value
  try { value = JSON.parse(block.text) } catch { return { error: block.text } }
  assert.deepEqual(response.result.structuredContent, value, 'tools expose the same structured data to the UI and model')
  return value
}

async function invoke(args, connection = client) {
  return await invokeTool('fl_upgrade_dashboard', args, connection)
}

async function invokeTool(name, args, connection = client) {
  const response = await connection.request('tools/call', {
    name, arguments: args,
  })
  return { response, value: toolValue(response) }
}

function assertFailure(outcome) {
  assert(outcome.response.error || outcome.response.result?.isError === true ||
    outcome.value.ok === false || outcome.value.error, 'operation must fail explicitly')
}

before(async () => {
  temporary = fs.mkdtempSync(path.join(scratchRoot, 'fl-codex-bridge-'))
  checkout = path.join(temporary, 'checkout')
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(checkout, 'fl_dashboard'), { recursive: true })
  fs.mkdirSync(path.join(checkout, 'runs', 'configured'), { recursive: true })
  fs.writeFileSync(path.join(checkout, 'scripts', 'flflow.py'), '# fixture entry point\n')
  fs.writeFileSync(path.join(checkout, 'runs', 'configured', 'projects.json'), '{"projects": []}\n')
  fake = http.createServer((req, res) => {
    const request = { method: req.method, url: req.url, host: req.headers.host,
      origin: req.headers.origin, fetchSite: req.headers['sec-fetch-site'], body: '' }
    requests.push(request)
    req.on('data', chunk => { request.body += chunk.toString('utf8') })
    req.on('end', () => {
      const target = new URL(req.url, 'http://localhost')
      const outcome = target.pathname === '/api/projects'
        ? { status: 200, body: { projects: [{ id: 'vllm', label: 'vLLM-Plugin-FL' }], multi_project: true } }
        : reply(target, request)
      res.writeHead(outcome.status || 200, { 'Content-Type': outcome.text ? 'text/plain' : 'application/json' })
      res.end(outcome.text ?? JSON.stringify(outcome.body))
    })
  })
  fake.listen(0, '127.0.0.1')
  await once(fake, 'listening')
  port = fake.address().port
  const output = path.join(temporary, 'package')
  const packed = spawnSync(process.env.PYTHON || 'python', [
    '-B', path.join(repo, 'scripts', 'pack_codex_plugin.py'),
    '--output-dir', output, '--repo-path', checkout, '--port', String(port),
  ], { cwd: repo, encoding: 'utf8', windowsHide: true })
  assert.equal(packed.status, 0, packed.stderr || packed.stdout)
  installed = path.join(output, 'fl-upgrade-workflow')
  assert(fs.existsSync(path.join(installed, 'dashboard.mjs')), 'shared implementation ships inside package')
  client = connectMcp()
  await initialize(client)
})

after(async () => {
  if (client) await client.close()
  if (fake?.listening) await new Promise(resolve => fake.close(resolve))
  if (temporary) {
    assert(path.resolve(temporary).startsWith(scratchRoot + path.sep), 'cleanup stays inside scratch storage')
    fs.rmSync(temporary, { recursive: true, force: true })
  }
})

test('installed plugin speaks MCP and declares a bounded tool schema', async () => {
  const declaration = JSON.parse(fs.readFileSync(path.join(installed, '.mcp.json'), 'utf8')).mcpServers.fl_upgrade_workflow
  assert.equal(path.resolve(installed, declaration.cwd || ''), installed, 'host launches the plugin from its installed directory')
  assert(declaration.cwd, 'a relative script requires an explicit plugin-root cwd')
  assert(declaration.args.every(arg => !arg.includes('${')), 'runtime arguments do not rely on unsupported placeholder expansion')
  const ping = await client.request('ping', {})
  assert.deepEqual(ping.result, {})
  const listed = await client.request('tools/list', {})
  const tool = listed.result?.tools?.find(row => row.name === 'fl_upgrade_dashboard')
  assert(tool, 'the dashboard tool is available after initialization')
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.deepEqual([...tool.inputSchema.properties.action.enum].sort(), ['read', 'start', 'status', 'stop'])
  assert.equal(tool.inputSchema.properties.full, undefined, 'raw responses are not exposed')
  const missing = await client.request('unimplemented/method', {})
  assert.equal(missing.error?.code, -32601)
  assert.equal(requests.length, 0, 'installation and MCP initialization do not start or query a dashboard')
})

test('the actual MCP declaration starts correctly through a linked plugin directory', async t => {
  const linked = path.join(temporary, 'linked-plugin-cache')
  assert(path.resolve(linked).startsWith(path.resolve(temporary) + path.sep), 'the cache alias stays inside scratch storage')
  try {
    fs.symlinkSync(installed, linked, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (process.platform !== 'win32' && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) {
      t.skip(`directory symlink unavailable: ${error.code}`)
      return
    }
    throw error
  }
  assert.equal(fs.realpathSync(linked), fs.realpathSync(installed))
  let linkedClient
  try {
    linkedClient = connectMcp({}, linked)
    await initialize(linkedClient)
    assert.deepEqual((await linkedClient.request('ping', {})).result, {})
    const listed = await linkedClient.request('tools/list', {})
    assert(listed.result.tools.some(tool => tool.name === 'fl_upgrade_open'))
  } finally {
    if (linkedClient) await linkedClient.close()
    assert(fs.lstatSync(linked).isSymbolicLink(), 'cleanup removes only the generated directory link')
    fs.unlinkSync(linked)
    assert(fs.existsSync(path.join(installed, 'server.mjs')), 'removing the cache alias preserves its package target')
  }
})

test('malformed and oversized messages recover at the next complete JSON line', async () => {
  client.raw('{invalid JSON\n')
  const malformed = await client.nextUnexpected()
  assert.equal(malformed.id, null)
  assert.equal(malformed.error?.code, -32700)
  client.raw(`"${'x'.repeat(1024 * 1024 + 20)}"\n`)
  const oversized = await client.nextUnexpected()
  assert.equal(oversized.id, null)
  assert.equal(oversized.error?.code, -32600)
  assert.deepEqual((await client.request('ping', {})).result, {})
})

test('the empty-input entry point opens a versioned MCP Apps resource', async () => {
  const listed = await client.request('tools/list', {})
  const open = listed.result.tools.find(row => row.name === 'fl_upgrade_open')
  assert(open, 'a tool exists for the plugin entry point')
  assert.equal(open.inputSchema.type, 'object')
  assert.equal(open.inputSchema.additionalProperties, false)
  assert.deepEqual(Object.keys(open.inputSchema.properties || {}), [])
  assert.deepEqual(open.inputSchema.required || [], [])
  assert.deepEqual(open._meta?.['openai/ui']?.entrypoints?.map(entry => entry.type).sort(), ['global', 'thread'])
  const version = JSON.parse(fs.readFileSync(path.join(installed, '.codex-plugin', 'plugin.json'), 'utf8')).version
  assert.equal(open._meta?.ui?.resourceUri, `ui://fl-workflow/workbench-${version}.html`)
  const opened = await invokeTool('fl_upgrade_open', {})
  assert.equal(opened.value.state.running, true)
  assert.equal(opened.value.state.dashboardUrl, `http://127.0.0.1:${port}/`)
  const projects = Array.isArray(opened.value.projects) ? opened.value.projects : opened.value.projects?.projects
  assert(Array.isArray(projects), 'the entry point provides project metadata to render')
  assert(projects.some(project => project.id === 'vllm'))
  assertFailure(await invokeTool('fl_upgrade_open', { action: 'start' }))
})

test('UI discovery serves only the registered self-contained MCP Apps document', async () => {
  const tools = await client.request('tools/list', {})
  const uri = tools.result.tools.find(row => row.name === 'fl_upgrade_open')._meta.ui.resourceUri
  const listed = await client.request('resources/list', {})
  const resource = listed.result?.resources?.find(row => row.uri === uri)
  assert(resource, 'the tool template is registered as a resource')
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app')
  const read = await client.request('resources/read', { uri })
  const content = read.result?.contents?.find(row => row.uri === uri)
  assert.equal(content?.mimeType, 'text/html;profile=mcp-app')
  assert.deepEqual(content?._meta?.ui?.csp, { connectDomains: [], resourceDomains: [], frameDomains: [] })
  assert.match(content.text, /<!doctype html>/i)
  assert.match(content.text, /ui\/initialize/)
  assert.match(content.text, /tools\/call/)
  assert.match(content.text, /postMessage/)
  const version = JSON.parse(fs.readFileSync(path.join(installed, '.codex-plugin', 'plugin.json'), 'utf8')).version
  assert.doesNotMatch(content.text, /__FL_PLUGIN_VERSION__/, 'served UI replaces every version template token')
  assert(content.text.includes(`MCP App · ${version}`), 'the footer reports the installed plugin version')
  const appVersion = /appInfo\s*:\s*\{[^}]*\bversion\s*:\s*['"]([^'"]+)['"]/.exec(content.text)?.[1]
  assert.equal(appVersion, version, 'the UI host handshake uses the installed plugin version')
  assert.doesNotMatch(content.text, /\b(?:fetch|WebSocket|EventSource)\s*\(|\bXMLHttpRequest\b/, 'UI data travels through the host tool bridge')
  assert.doesNotMatch(content.text, /<iframe\b|<script\b[^>]*\bsrc\s*=/i, 'the resource renders its own packaged UI')
  for (const arbitrary of ['file:///etc/passwd', 'ui://fl-workflow/../../settings.json', `${uri}?path=settings.json`]) {
    const denied = await client.request('resources/read', { uri: arbitrary })
    assert(denied.error, 'unregistered resource URIs are rejected')
    assert.equal(denied.result, undefined)
  }
})

test('an existing dashboard is adopted without taking ownership or stopping it', async () => {
  const status = (await invoke({ action: 'status' })).value
  assert.equal(status.configured, true)
  assert.equal(status.running, true)
  assert.equal(status.managed, false)
  assert.equal(status.adopted, true)
  assert.equal(status.dashboardUrl, `http://127.0.0.1:${port}/`)
  const start = await invoke({ action: 'start' })
  assert.equal(start.value.state?.running ?? start.value.running, true)
  assertFailure(await invoke({ action: 'stop' }))
  assert.equal((await invoke({ action: 'status' })).value.running, true)
  assert(requests.every(request => request.method === 'GET'), 'adoption never sends control requests')
})

test('invalid optional launch settings do not hide a running shared dashboard', async () => {
  const launchFile = path.join(checkout, 'runs', 'configured', 'launch.json')
  try {
    for (const saved of [null, [], 42, 'invalid']) {
      fs.writeFileSync(launchFile, JSON.stringify(saved))
      const state = (await invoke({ action: 'status' })).value
      assert.equal(state.configured, true)
      assert.equal(state.configReason, null)
      assert.equal(state.running, true)
      assert.equal(state.managed, false)
      assert.equal(state.adopted, true)
      assert.equal((await invoke({ action: 'start' })).value.ok, true)
    }
  } finally {
    fs.rmSync(launchFile, { force: true })
  }
})

test('read paths and arguments reject mutation, raw output and arbitrary destinations', async () => {
  const before = requests.length
  for (const args of [
    { action: 'delete' },
    { action: 'read', path: '/api/codex-sessions' },
    { action: 'read', path: '/api/workflow-runs' },
    { action: 'read', path: '/api/workflow-control', project: 'vllm' },
    { action: 'read', path: '/api/agent-settings' },
    { action: 'read', path: '/api/logs' },
    { action: 'read', path: 'https://example.invalid/api/projects' },
    { action: 'read', path: '/api/projects?token=secret' },
    { action: 'read', path: '/api/projects', full: true },
    { action: 'read', path: '/api/branches', branch: ['dev'] },
    { action: 'status', path: '/api/projects' },
  ]) assertFailure(await invoke(args))
  const unknown = await client.request('tools/call', { name: 'missing-tool', arguments: {} })
  assertFailure({ response: unknown, value: toolValue(unknown) })
  assert(requests.slice(before).every(request => request.method === 'GET' &&
    new URL(request.url, 'http://localhost').pathname === '/api/projects'))
})

test('workflow summaries isolate the project and branch and exclude private receipts', async () => {
  const row = {
    project_id: 'sglang', branch: 'dev/test', kind: 'precision_check', backend: 'ascend',
    executor: 'harness', status: 'idle', started_at: '2026-01-01T00:00:00Z',
    prompt: 'private prompt', session: 'private session', ticket: 'private ticket',
    checkpoints: [{ evidence: 'private evidence' }], step_progress: { current: 1 },
    checkpoint_gate: { blocked: true, step: 2, status: 'reported', label: 'private label' },
  }
  reply = () => ({ body: {
    plans: { precision_check: ['环境准备', '精度对齐报告'], custom: ['private'] },
    runs: [row, { ...row, project_id: 'vllm' }, { ...row, branch: 'other' }, { ...row, kind: 'private' }],
  } })
  const { value } = await invoke({ action: 'read', path: '/api/workflow-runs', project: 'sglang', branch: 'dev/test' })
  assert.equal(value.ok, true)
  assert.deepEqual(value.body.kinds, ['precision_check'])
  assert.equal(value.body.runs.length, 1)
  assert.equal(value.body.runs[0].branch, 'dev/test')
  assert.deepEqual(value.body.runs[0].step, { current: 2, total: 2, label: '精度对齐报告' })
  assert.equal(value.body.runs[0].checkpoint, 'reported')
  assert.doesNotMatch(JSON.stringify(value), /private/)
})

test('Codex drops archived and missing runs without hiding completed ones', async () => {
  const run = { project_id: 'vllm', branch: 'dev', executor: 'harness', kind: 'backend_adapt', status: 'completed' }
  reply = () => ({ body: { runs: [
    { ...run, archived: true }, { ...run, status: 'archived' }, { ...run, status: 'missing' },
    { ...run, executor: 'flagscale', archived_at: '2026-01-01' }, { ...run, deleted_at: '2026-01-01' },
    { ...run, archived: false, backend: 'cuda' },
  ] } })
  const { value } = await invoke({ action: 'read', path: '/api/workflow-runs', project: 'vllm' })
  assert.deepEqual(value.body.runs.map(row => row.backend), ['cuda'])
})

test('task counts exclude archived records and unavailable native placeholders only', async () => {
  const native = { source: 'codex_native', status: 'unknown', branch: 'dev' }
  reply = () => ({ body: { tasks: [
    { ...native, id: 'unavailable', error: 'Native task runtime record unavailable; status is unknown' },
    { ...native, id: 'readable', progress_summary: 'checking' },
    { id: 'old', archived: true }, { id: 'removed', deleted_at: '2026-01-01' },
    { id: 'failed', status: 'failed', error: 'test failed' },
  ] } })
  const { value } = await invoke({ action: 'read', path: '/api/adaptation-tasks', project: 'vllm' })
  assert.deepEqual(value.body.tasks.map(row => row.id), ['readable', 'failed'])
  assert.equal(value.body.task_count, 2)
})

test('read queries preserve branch names and rewrite the loopback Host', async () => {
  reply = () => ({ body: { branch: 'feature/a & b', branches: ['feature/a & b'] } })
  const { value } = await invoke({ action: 'read', path: '/api/branches', project: 'vllm', branch: 'feature/a & b' })
  assert.equal(value.ok, true)
  assert.equal(value.summarized, true)
  const request = requests.findLast(row => row.url.startsWith('/api/branches'))
  const target = new URL(request.url, 'http://localhost')
  assert.equal(target.searchParams.get('project'), 'vllm')
  assert.equal(target.searchParams.get('branch'), 'feature/a & b')
  assert.equal(target.searchParams.size, 2)
  assert.equal(request.host, `127.0.0.1:${port}`)
})

test('UTF-8 characters survive a transport chunk split inside a multibyte character', async () => {
  const branch = '适配/分支'
  reply = () => ({ body: { branch, branches: [branch] } })
  const response = await client.request('tools/call', {
    name: 'fl_upgrade_dashboard',
    arguments: { action: 'read', path: '/api/branches', project: 'vllm', branch },
  }, 20000, bytes => bytes.indexOf(Buffer.from('适')) + 1)
  const value = toolValue(response)
  assert.equal(value.ok, true)
  assert.equal(value.body.branch, branch)
  const request = requests.findLast(row => row.url.startsWith('/api/branches'))
  assert.equal(new URL(request.url, 'http://localhost').searchParams.get('branch'), branch)
})

test('task summaries keep progress but drop machine details and redact agent prose', async () => {
  reply = () => ({ body: { tasks: [{
    id: 'task-1', backend: 'cuda', branch: 'dev', status: 'running',
    worktree: '/root/private/work', ssh_alias: 'private-machine',
    ssh_connection: 'operator@private-machine', remote_workspace: '/root/private/work',
    rollout_path: 'C:\\private\\history', goal: 'private-machine raw diagnostic',
    progress_summary: 'checking /home/operator/build',
    last_agent_message: 'checked C:\\private\\project via operator@gpu-secret at 10.1.2.3',
    plan: [{ step: 'test /root/private/work', status: 'in_progress' }],
  }] } })
  const { value } = await invoke({ action: 'read', path: '/api/adaptation-tasks', project: 'vllm' })
  assert.equal(value.ok, true)
  assert.equal(value.body.tasks[0].status, 'running')
  assert.equal(value.body.tasks[0].backend, 'cuda')
  const encoded = JSON.stringify(value)
  for (const leak of ['private-machine', '/root/private', '/home/operator', 'C:\\\\private',
    'operator@', 'gpu-secret', '10.1.2.3', 'ssh_alias', 'rollout_path', 'remote_workspace']) {
    assert.equal(encoded.includes(leak), false, `leaked ${leak}`)
  }
  assert(encoded.includes('[path]'))
  assert(encoded.includes('[host]'))
})

test('device and branch summaries preserve evidence while removing private diagnostics', async () => {
  reply = target => target.pathname === '/api/devices'
    ? { body: { updated_at: '2026-01-02T03:04:05Z', summary: { total: 2 }, hosts: [{
      id: 'node-1', label: 'GPU 10.1.2.3', backend: 'cuda', verdict: 'available',
      ssh_connection: 'operator@private-machine', identity_file: '/root/private/key.pem',
      accel: { total: 2, free: 1, busy: 1, cards: [{ processes: [{ command: '/root/private/train.py' }] }] },
    }] } }
    : { body: { branch: 'dev', head: 'a'.repeat(40), observed_at: '2026-01-02T03:04:05Z',
      errors: ['failed git in /root/private/checkout using operator@private-machine'],
      collection: { status: 'error', error: 'cannot read /root/private/checkout at 10.1.2.3' },
      backends: [{ id: 'cuda', ci: { status: 'passed', scope: 'accepted' },
        gate: { status: 'passed', total: 2, passed: 2, source_thread: '/root/private/session', audit_sources: ['secret'] } }],
    } }
  const devices = (await invoke({ action: 'read', path: '/api/devices' })).value
  assert.equal(devices.body.updated_at, '2026-01-02T03:04:05Z')
  assert.equal(devices.body.hosts[0].accel.free, 1)
  const branch = (await invoke({ action: 'read', path: '/api/branch-status', project: 'vllm', branch: 'dev' })).value
  assert.equal(branch.body.error_count, 1)
  assert.equal(branch.body.backends[0].ci.status, 'passed')
  const encoded = JSON.stringify([devices, branch])
  for (const leak of ['/root/private', '10.1.2.3', 'private-machine', 'identity_file', 'source_thread', 'audit_sources', 'processes']) {
    assert.equal(encoded.includes(leak), false, `leaked ${leak}`)
  }
})

test('public HTTPS PR and commit links survive redaction beside local filesystem paths', async () => {
  const commit = 'a'.repeat(40)
  const prUrl = 'https://github.com/example/fl-plugin/pull/123'
  const headUrl = `https://github.com/example/fl-plugin/commit/${commit}`
  const ciUrl = 'https://github.com/example/fl-plugin/actions/runs/456'
  reply = () => ({ body: { branch: 'dev', head: commit, head_url: headUrl, backends: [{
    id: 'cuda', pr: { number: 123, state: 'open', merged: false, url: prUrl },
    ci: { status: 'passed', scope: 'accepted', url: ciUrl,
      detail: `See ${prUrl}; report C:/private/report.txt; logs C:\\private\\logs; cache /home/operator/private` },
  }] } })
  const { value } = await invoke({ action: 'read', path: '/api/branch-status', project: 'vllm', branch: 'dev' })
  assert.equal(value.ok, true)
  assert.equal(value.body.head_url, headUrl)
  assert.equal(value.body.backends[0].pr.url, prUrl)
  assert.equal(value.body.backends[0].ci.url, ciUrl)
  assert(value.body.backends[0].ci.detail.includes(prUrl))
  assert.match(value.body.backends[0].ci.detail, /\[path\]/)
  const encoded = JSON.stringify(value)
  for (const local of ['C:/private', 'C:\\\\private', '/home/operator/private']) {
    assert.equal(encoded.includes(local), false, `leaked ${local}`)
  }
})

test('HTTP and JSON failures return explicit errors without raw diagnostics', async () => {
  for (const status of [503, 200]) {
    reply = () => ({ status, text: 'traceback /root/private/settings using operator@private-machine' })
    const outcome = await invoke({ action: 'read', path: '/api/branch-status', project: 'vllm' })
    assertFailure(outcome)
    const encoded = JSON.stringify(outcome)
    assert.equal(encoded.includes('/root/private'), false)
    assert.equal(encoded.includes('operator@private-machine'), false)
  }
})

test('refresh only queues allowlisted collectors and returns redacted acknowledgements', async () => {
  const before = requests.length
  reply = target => target.pathname === '/api/branch-refresh'
    ? { body: { branch: 'feature/a & b', observed_at: '2026-01-02T03:04:05Z', backends: [],
      errors: ['git failed in /root/private/source'], collection: { error: 'cannot read /root/private/source at 10.1.2.3' },
      secret: 'private-result', worktree: '/root/private/source',
    } }
    : { body: { refreshing: true, accepted: true, updated_at: '2026-01-02T03:04:05Z',
      hosts: [{ ssh_alias: 'private-machine', identity_file: '/root/private/key.pem' }], output: 'private-result',
    } }
  const branch = await invokeTool('fl_upgrade_refresh', { target: 'branch', project: 'vllm', branch: 'feature/a & b' })
  assert.equal(branch.value.ok, true)
  assert.equal(branch.value.status, 200)
  assert.equal(branch.value.body.branch, 'feature/a & b')
  const devices = await invokeTool('fl_upgrade_refresh', { target: 'devices', project: 'vllm' })
  assert.equal(devices.value.ok, true)
  assert.equal(devices.value.body.refreshing, true)
  const posted = requests.slice(before).filter(row => row.method === 'POST')
  assert.equal(posted.length, 2)
  const branchUrl = new URL(posted[0].url, 'http://localhost')
  assert.equal(branchUrl.pathname, '/api/branch-refresh')
  assert.equal(branchUrl.searchParams.get('project'), 'vllm')
  assert.equal(branchUrl.searchParams.size, 1)
  assert.deepEqual(JSON.parse(posted[0].body), { wait: false, branch: 'feature/a & b' })
  const devicesUrl = new URL(posted[1].url, 'http://localhost')
  assert.equal(devicesUrl.pathname, '/api/devices/refresh')
  assert.equal(devicesUrl.searchParams.get('project'), 'vllm')
  assert.deepEqual(JSON.parse(posted[1].body), {})
  for (const request of posted) {
    assert.equal(request.host, `127.0.0.1:${port}`)
    assert.equal(request.origin, `http://127.0.0.1:${port}`)
    assert.equal(request.fetchSite, 'same-origin')
  }
  const encoded = JSON.stringify([branch.value, devices.value])
  for (const leak of ['/root/private', '10.1.2.3', 'private-machine', 'private-result', 'identity_file', 'ssh_alias', '"hosts"']) {
    assert.equal(encoded.includes(leak), false, `leaked ${leak}`)
  }
})

test('refresh rejects task, credential and caller-controlled request parameters', async () => {
  const before = requests.length
  for (const args of [
    { target: 'tasks' }, { target: 'credential' },
    { target: 'branch', path: '/api/codex-sessions' },
    { target: 'devices', url: 'https://example.invalid/' },
    { target: 'devices', profile: 'private-machine' },
    { target: 'devices', branch: 'dev' },
    { target: 'branch', body: { wait: true } },
    { target: 'branch', project: ['vllm'] },
  ]) assertFailure(await invokeTool('fl_upgrade_refresh', args))
  assert.equal(requests.slice(before).some(row => row.method === 'POST'), false)
  for (const status of [503, 200]) {
    reply = () => ({ status, text: 'private-result at /root/private/source using operator@private-machine' })
    const failed = await invokeTool('fl_upgrade_refresh', { target: 'branch', project: 'vllm' })
    assertFailure(failed)
    const encoded = JSON.stringify(failed)
    for (const leak of ['/root/private', 'private-machine', 'private-result']) assert.equal(encoded.includes(leak), false)
  }
})

test('another loopback service is neither adopted, overwritten nor stopped', async () => {
  const foreignRequests = []
  const foreign = http.createServer((req, res) => {
    foreignRequests.push({ method: req.method, url: req.url })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"service":"unrelated"}')
  })
  foreign.listen(0, '127.0.0.1')
  await once(foreign, 'listening')
  const isolated = connectMcp({ FL_WORKFLOW_PORT: String(foreign.address().port) })
  try {
    await initialize(isolated)
    const status = (await invoke({ action: 'status' }, isolated)).value
    assert.equal(status.running, false)
    assert.equal(status.adopted, false)
    assertFailure(await invoke({ action: 'start' }, isolated))
    assert.equal((await invoke({ action: 'stop' }, isolated)).value.ok, true)
    assert.equal(foreign.listening, true)
    assert(foreignRequests.every(row => row.method === 'GET' && row.url === '/api/projects'))
  } finally {
    await isolated.close()
    await new Promise(resolve => foreign.close(resolve))
  }
})

test('a dashboard started by this MCP instance uses fixed loopback arguments and can be stopped', async () => {
  const reservation = http.createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const ownPort = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const marker = path.join(temporary, 'started.json')
  fs.writeFileSync(path.join(checkout, 'scripts', 'flflow.py'), `import json, os, sys\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\nfrom pathlib import Path\nargs = sys.argv[1:]\nPath(os.environ['TEST_FL_WORKFLOW_STARTED']).write_text(json.dumps({'args': args, 'pid': os.getpid()}))\nclass Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        body = json.dumps({'projects': [], 'multi_project': True}).encode()\n        self.send_response(200)\n        self.send_header('Content-Length', str(len(body)))\n        self.end_headers()\n        self.wfile.write(body)\n    def log_message(self, *args):\n        pass\nHTTPServer(('127.0.0.1', int(args[args.index('--port') + 1])), Handler).serve_forever()\n`)
  // A stale host-specific launcher must never provide executable argv to MCP.
  fs.writeFileSync(path.join(checkout, 'runs', 'configured', 'launch.json'), JSON.stringify({
    python: 'unexpected-program', arguments: ['serve', '--host', '0.0.0.0', '--port', '1'],
  }))
  const owned = connectMcp({
    FL_WORKFLOW_PORT: String(ownPort),
    FL_WORKFLOW_PYTHON: process.env.PYTHON || 'python',
    TEST_FL_WORKFLOW_STARTED: marker,
  })
  try {
    await initialize(owned)
    const started = await invoke({ action: 'start' }, owned)
    assert.equal(started.value.ok, true, JSON.stringify(started.value))
    const status = (await invoke({ action: 'status' }, owned)).value
    assert.equal(status.running, true)
    assert.equal(status.managed, true)
    assert.equal(status.adopted, false)
    const launch = JSON.parse(fs.readFileSync(marker, 'utf8'))
    assert.deepEqual(launch.args, ['serve', '--projects-config',
      path.join(checkout, 'runs', 'configured', 'projects.json'), '--host', '127.0.0.1', '--port', String(ownPort)])
    const stopped = await invoke({ action: 'stop' }, owned)
    assert.equal(stopped.value.ok, true)
    assert.equal((await invoke({ action: 'status' }, owned)).value.running, false)
    assertFailure(await invokeTool('fl_upgrade_refresh', { target: 'devices' }, owned))
  } finally {
    // Stop only the fixture process whose PID was recorded by our own script.
    try { await invoke({ action: 'stop' }, owned) } catch {}
    await owned.close()
    if (fs.existsSync(marker)) {
      const pid = JSON.parse(fs.readFileSync(marker, 'utf8')).pid
      try { process.kill(pid) } catch {}
    }
  }
})

test('maintenance is app-only and reload is limited to the packaged workbench', async () => {
  const listed = await client.request('tools/list', {})
  const tool = listed.result.tools.find(row => row.name === 'fl_upgrade_maintenance')
  assert.deepEqual(tool._meta.ui.visibility, ['app'])
  const { response, value } = await invokeTool(tool.name, { action: 'reload' })
  assert.deepEqual(value, { ok: true, installed: JSON.parse(fs.readFileSync(path.join(installed, '.codex-plugin/plugin.json'))).version, restartRequired: false })
  const resource = response.result._meta.workbench
  const current = await client.request('resources/read', { uri: resource.uri })
  assert.deepEqual(resource, current.result.contents[0])
  for (const args of [{ action: 'reload', path: 'settings.json' }, { action: 'install' }, { action: 'check_update', url: 'https://example.invalid' }]) {
    const result = await client.request('tools/call', { name: tool.name, arguments: args })
    assert.equal(result.error.code, -32602)
  }
})

test('update checks require a matching official stable Codex ZIP and compare numeric versions', async () => {
  const { checkUpdate } = await import(require('node:url').pathToFileURL(path.join(installed, 'server.mjs')).href)
  function release(version, extra = {}) {
    const tag = 'dsh-plugin-v' + version
    const name = 'fl-upgrade-workflow-codex-' + version + '.zip'
    return { tag_name: tag, assets: [{ name, browser_download_url: 'https://github.com/physics31415926/fl-plugin-upgrade-workflow/releases/download/' + tag + '/' + name }], ...extra }
  }
  const candidates = [release('7.10.0'), release('7.2.0'), release('8.1.0', { draft: true }),
    release('8.2.0', { prerelease: true }), release('8.3.0-rc.1'), release('8.4.0', { assets: [] }), release('8.5.0')]
  candidates.at(-1).assets[0].browser_download_url = 'https://example.invalid/private'
  let url
  const result = await checkUpdate(async endpoint => {
    url = endpoint
    return { ok: true, json: async () => candidates }
  })
  assert.match(url, /^https:\/\/api.github.com\/repos\//)
  assert.equal(result.latest, '7.10.0')
  assert.equal(result.newer, true)
  assert.equal(result.download, candidates[0].assets[0].browser_download_url)
  assert.equal((await checkUpdate(async () => ({ ok: false, status: 429 }))).error, 'rate-limited')
  assert.equal((await checkUpdate(async () => ({ ok: true, json: async () => [] }))).error, 'no-release')
  assert.equal((await checkUpdate(async () => { throw new Error('private') })).error, 'network')
})

test('FlagScale summaries exclude other scopes, archived rows and transcripts', async () => {
  const row = { title: 'Current', project_id: 'vllm', branch: 'dev', id: 'private', messages: ['private'] }
  reply = () => ({ body: { sessions: [row, { ...row, archived: true }, { ...row, project_id: 'other' }, { ...row, branch: 'other' }] } })
  assertFailure(await invoke({ action: 'read', path: '/api/flagscale-sessions' }))
  const { value } = await invoke({ action: 'read', path: '/api/flagscale-sessions', project: 'vllm', branch: 'dev' })
  assert.deepEqual(value.body.sessions.map(s => s.title), ['Current'])
  assert.equal(value.body.sessions[0].branch, 'dev')
  assert.doesNotMatch(JSON.stringify(value), /private/)
})

test('only the app can request the checked version and cannot supply paths or a URL', async () => {
  const name = 'fl_upgrade_install_update'
  const listed = await client.request('tools/list', {})
  const tool = listed.result.tools.find(row => row.name === name)
  assert.deepEqual(tool._meta.ui.visibility, ['app'])
  assert.equal(tool.annotations.readOnlyHint, false)
  for (const args of [{}, { version: '../test' }, { version: '9.1.0', url: 'https://example.invalid' },
    { version: '9.1.0', destination: 'elsewhere' }]) {
    const response = await client.request('tools/call', { name, arguments: args })
    assert.equal(response.error.code, -32602)
  }
  assert.equal((await invokeTool(name, { version: '9.1.0' })).value.error, 'stale')
})

test('installer rechecks the offer, restricts redirects and verifies the ZIP digest before activation', async () => {
  const { createUpdater } = await import(require('node:url').pathToFileURL(path.join(installed, 'server.mjs')).href)
  const version = '8.12.0'
  const bytes = Buffer.from('packaged bytes')
  const digest = 'sha256:' + require('node:crypto').createHash('sha256').update(bytes).digest('hex')
  const name = 'fl-upgrade-workflow-codex-' + version + '.zip'
  const tag = 'dsh-plugin-v' + version
  const url = 'https://github.com/physics31415926/fl-plugin-upgrade-workflow/releases/download/' + tag + '/' + name
  const cdn = 'https://release-assets.githubusercontent.com/fixture'
  let hash = digest, location = cdn, body = bytes, installs = 0, requests = 0
  const updater = createUpdater(async (input, options) => {
    requests++
    if (input.startsWith('https://api.github.com/')) {
      return Response.json([{ tag_name: tag, assets: [{ name, digest: hash, browser_download_url: url }] }])
    }
    assert.equal(options.redirect, 'manual')
    if (input === url) return new Response(null, { status: 302, headers: { location } })
    assert.equal(input, cdn)
    return new Response(body)
  }, async (target, data) => {
    installs++
    assert.equal(target, version)
    assert.deepEqual(data, bytes)
    return { ok: true }
  })
  assert.equal((await updater.apply(version)).error, 'stale')
  assert.equal(requests, 0)
  assert.equal((await updater.check()).latest, version)
  assert.equal(requests, 1)
  assert.equal((await updater.apply('9.0.0')).error, 'stale')
  hash = null
  assert.equal((await updater.apply(version)).error, 'stale')
  hash = digest
  location = 'https://release-assets.githubusercontent.com.example.invalid/test'
  assert.equal((await updater.apply(version)).error, 'integrity')
  location = cdn
  body = Buffer.from('tampered')
  assert.equal((await updater.apply(version)).error, 'integrity')
  assert.equal(installs, 0)
  body = bytes
  const first = updater.apply(version)
  assert.equal((await updater.apply(version)).error, 'busy')
  assert.deepEqual(await first, { ok: true, installed: version, restartRequired: true })
  assert.equal((await updater.check()).restartRequired, true)
  await updater.apply(version)
  assert.equal(installs, 1)
})

test('a verified upgrade replaces tools and UI on one connection and keeps dashboard ownership', async () => {
  const { pathToFileURL } = require('node:url')
  const { createHash } = require('node:crypto')
  const current = await import(pathToFileURL(path.join(installed, 'server.mjs')).href)
  const version = '8.14.1'
  const cache = path.join(path.dirname(installed), version)
  fs.cpSync(installed, cache, { recursive: true })
  const manifest = path.join(cache, '.codex-plugin/plugin.json')
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest)), version }))
  const hashes = {}
  for (const file of ['server.mjs', 'dashboard.mjs', '.codex-plugin/plugin.json', '.mcp.json', 'ui/workbench.html', 'update.py']) {
    hashes[file] = createHash('sha256').update(fs.readFileSync(path.join(cache, file))).digest('hex')
  }
  const replies = []
  const session = { send: reply => replies.push(reply), fail: assert.fail, service: { child: {} }, uris: new Set([current.UI_URI]) }
  const original = session.handle = current.createHandler(session)
  const call = async (method, params) => {
    await session.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
    return replies.shift().result
  }
  await assert.rejects(current.activateInstalled(session, version, { cache: installed, hashes }), /directory/)
  await assert.rejects(current.activateInstalled(session, version, {
    cache, hashes: { ...hashes, 'dashboard.mjs': 'wrong' },
  }), /differ/)
  assert.equal(session.handle, original)
  await current.activateInstalled(session, version, { cache, hashes })
  assert.notEqual(session.handle, original)
  const reload = await call('tools/call', { name: 'fl_upgrade_maintenance', arguments: { action: 'reload' } })
  assert.deepEqual(reload.structuredContent, { ok: true, installed: version, restartRequired: false })
  const resource = reload._meta.workbench
  assert.equal(resource.uri, 'ui://fl-workflow/workbench-' + version + '.html')
  assert(resource.text.includes(version))
  assert.equal((await call('resources/read', { uri: current.UI_URI })).contents[0].text, resource.text)
  const tools = (await call('tools/list', {})).tools
  assert.equal(tools.find(t => t.name === 'fl_upgrade_open')._meta.ui.resourceUri, resource.uri)
  const status = await call('tools/call', { name: 'fl_upgrade_dashboard', arguments: { action: 'status' } })
  assert.equal(status.structuredContent.managed, true)
})
