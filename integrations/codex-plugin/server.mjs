/** Local Codex MCP transport. The packaged dashboard.mjs is the Harness module;
 * only its pure request/projection helpers are used, never its plugin apply(). */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dashboardBridge } from './dashboard.mjs'

const { slowReadPaths, callUpstream, summarizeUpstream, redactText } = dashboardBridge
const WORKFLOWS = '/api/workflow-runs'
const SESSIONS = '/api/flagscale-sessions'
const readPaths = [...dashboardBridge.readPaths, WORKFLOWS, SESSIONS]
const workflowKinds = ['version_upgrade', 'backend_adapt', 'precision_check']

// Apply visibility rules before the summary drops lifecycle fields and counts rows.
function visibleRecord(row) {
  return row && !row.archived && !row.archived_at && !row.deleted_at
    && row.status !== 'archived' && row.status !== 'deleted'
}

function sessionSummary(body, { project, branch }) {
  if (!Array.isArray(body?.sessions)) throw new Error('invalid session response')
  const sessions = body.sessions.filter(row => visibleRecord(row) && row.project_id === project
    && (!branch || row.branch === branch)).map(row => ({
      title: redactText(row.title, 80), model: redactText(row.session_model || row.model, 100),
      branch: redactText(row.branch, 200),
      status: typeof row.status === 'string' ? row.status.slice(0, 40) : null,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at.slice(0, 35) : null,
    }))
  return { sessions }
}

// The upstream endpoint returns all projects and private receipts even for a
// scoped query. Never pass those objects to the general-purpose summarizer.
function workflowSummary(body, { project, branch }) {
  if (!Array.isArray(body?.runs)) throw new Error('invalid workflow response')
  const plans = body.plans || {}
  const kinds = workflowKinds.filter(kind => Array.isArray(plans[kind]) && plans[kind].length > 0)
  const runs = body.runs.filter(row => visibleRecord(row) && row.project_id === project && (!branch || row.branch === branch)
    && !(row.executor === 'harness' && row.status === 'missing')
    && workflowKinds.includes(row.kind) && ['harness', 'flagscale'].includes(row.executor))
    .map(row => {
      const step = row.step_progress?.current
      const gate = row.checkpoint_gate
      const plan = plans[row.kind]
      const valid = n => Array.isArray(plan) && Number.isInteger(n) && n >= 1 && n <= plan.length
      const position = gate?.blocked && valid(gate.step) ? gate.step : step
      const label = valid(position) ? plan[position - 1] : null
      return {
        kind: row.kind, executor: row.executor, branch: redactText(row.branch, 200),
        backend: typeof row.backend === 'string' ? row.backend.slice(0, 64) : null,
        status: typeof row.status === 'string' ? row.status.slice(0, 40) : null,
        started_at: typeof row.started_at === 'string' ? row.started_at.slice(0, 35) : null,
        step: typeof label === 'string' ? { current: position, total: plan.length, label: label.slice(0, 40) } : null,
        checkpoint: gate?.blocked && valid(gate.step) && ['reported', 'failed', 'stale', 'missing'].includes(gate.status)
          ? gate.status : null,
      }
    })
  return { kinds, runs }
}
const MAX_MESSAGE_BYTES = 1024 * 1024
const MAX_RESULT_BYTES = 256 * 1024
const ROOT = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(join(ROOT, '.codex-plugin', 'plugin.json'), 'utf8')).version
export const UI_URI = `ui://fl-workflow/workbench-${VERSION}.html`
const UI_MIME = 'text/html;profile=mcp-app'
const releases = dashboardBridge.releases

// Only offer stable releases with the matching Codex ZIP on our repository.
export async function checkUpdate(request = fetch) {
  try {
    const response = await request(releases.api + '?per_page=20', {
      redirect: 'error', signal: AbortSignal.timeout(releases.timeout),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'fl-upgrade-workflow-codex/' + VERSION },
    })
    if (!response.ok) return { ok: false, error: [403, 429].includes(response.status) ? 'rate-limited' : 'network' }
    const rows = await response.json()
    let latest = null, digest = null
    for (const row of rows) {
      if (row?.draft || row?.prerelease || typeof row?.tag_name !== 'string' || !row.tag_name.startsWith(releases.tagPrefix)) continue
      const version = row.tag_name.slice(releases.tagPrefix.length)
      if (!/^\d+\.\d+\.\d+$/.test(version) || !Array.isArray(row.assets)) continue
      const name = `fl-upgrade-workflow-codex-${version}.zip`
      const url = releases.page + '/download/' + row.tag_name + '/' + name
      const asset = row.assets.find(item => item?.name === name && item.browser_download_url === url)
      if (!asset) continue
      if (!latest || releases.compareVersions(version, latest) > 0) {
        latest = version
        digest = /^sha256:[a-f0-9]{64}$/.test(asset.digest) ? asset.digest : null
      }
    }
    if (!latest) return { ok: false, error: 'no-release' }
    const tag = releases.tagPrefix + latest
    return { ok: true, installed: VERSION, latest, digest, newer: releases.compareVersions(VERSION, latest) < 0,
      notes: releases.page + '/tag/' + tag,
      download: releases.page + '/download/' + tag + '/fl-upgrade-workflow-codex-' + latest + '.zip' }
  } catch (error) {
    return { ok: false, error: error?.name === 'TimeoutError' ? 'timeout' : 'network' }
  }
}

async function downloadUpdate(release, request) {
  let url = new URL(release.download)
  const signal = AbortSignal.timeout(30000)
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password
        || !releases.isReleaseDownloadHost(url.hostname)) return null
    const response = await request(url.href, { signal, redirect: 'manual', credentials: 'omit' })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) return null
      url = new URL(location, url)
      continue
    }
    if (!response.ok || !response.body) throw new Error('download')
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > releases.maxBytes) return null
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    return 'sha256:' + createHash('sha256').update(bytes).digest('hex') === release.digest ? bytes : null
  }
  return null
}

function installArchive(version, bytes) {
  const python = loadSettings().pythonPath || (process.platform === 'win32' ? 'python' : 'python3')
  return new Promise(resolve => {
    const child = spawn(python, ['-I', '-B', join(ROOT, 'update.py'), VERSION, version], {
      cwd: ROOT, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', part => { output += part })
    child.on('error', () => resolve({ ok: false, error: 'python' }))
    child.stdin.on('error', () => {}) // An early exit is handled by close.
    child.on('close', () => {
      try { resolve(JSON.parse(output)) }
      catch { resolve({ ok: false, error: 'python' }) }
    })
    child.stdin.end(bytes)
  })
}

export function createUpdater(request = fetch, install = installArchive) {
  let offer, pending, busy = false
  return {
    async check() {
      if (pending) return pending
      if (busy) return { ok: false, error: 'busy' }
      const result = await checkUpdate(request)
      offer = result.newer && result.digest ? result : null
      return result
    },
    async apply(version) {
      if (busy) return { ok: false, error: 'busy' }
      if (pending) return pending
      const chosen = offer
      if (!chosen || chosen.latest !== version) return { ok: false, error: 'stale' }
      busy = true
      try {
        const fresh = await checkUpdate(request)
        if (!fresh.ok) return fresh
        if (!fresh.newer || fresh.latest !== version || chosen.digest !== fresh.digest) {
          return { ok: false, error: 'stale' }
        }
        const data = await downloadUpdate(fresh, request)
        if (!data) return { ok: false, error: 'integrity' }
        const result = await install(version, data)
        if (!result.ok) return result
        pending = { ok: true, installed: version, restartRequired: !result.activated }
        return pending
      } catch {
        return { ok: false, error: 'download' }
      } finally {
        busy = false
      }
    },
  }
}

export function loadSettings(root = ROOT, env = process.env) {
  const file = join(root, 'settings.json')
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error('invalid plugin settings')
  return {
    repoPath: env.FL_WORKFLOW_REPO ?? settings.repoPath ?? '',
    port: env.FL_WORKFLOW_PORT ?? settings.port ?? 8766,
    pythonPath: env.FL_WORKFLOW_PYTHON ?? settings.pythonPath ?? '',
    projectsConfig: env.FL_WORKFLOW_PROJECTS_CONFIG ?? settings.projectsConfig ?? '',
  }
}

function normalizeSettings(raw) {
  const port = Number(raw.port ?? 8766)
  if ((raw.port !== undefined && !['number', 'string'].includes(typeof raw.port))
    || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be an integer from 1 to 65535')
  const path = key => {
    const value = raw[key] ?? ''
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error(`invalid ${key}`)
    if (value && !isAbsolute(value)) throw new Error(`${key} must be absolute`)
    return value ? resolve(value) : ''
  }
  const pythonPath = raw.pythonPath ?? ''
  if (typeof pythonPath !== 'string' || /[\0\r\n]/.test(pythonPath)) throw new Error('invalid pythonPath')
  return { port, repoPath: path('repoPath'), projectsConfig: path('projectsConfig'), pythonPath }
}

// Keep the shared field projections and redact all remaining prose as well.
// The fallback routes include capability documents, so remove private keys
// recursively before returning them. No raw/full response mode is exposed.
const PRIVATE_KEY = /(?:password|secret|token|credential|api[_-]?key|identity[_-]?file|ssh|worktree|workspace|rollout|model_paths|source_thread|audit_sources|description_blocks|base_url|config_path|log_path)/i
export function sanitize(value, depth = 0) {
  if (depth > 24) return null
  if (typeof value === 'string') {
    return redactText(value.replace(/(?:https?|ssh):\/\/[^\s/]+@[^\s]+/gi, '[url]'), 8000)
      .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]+/g, '[secret]')
      .replace(/\/(?:tmp|var|opt|srv|mnt|media|etc)\/[^\s"'<>|)\]]*/g, '[path]')
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !PRIVATE_KEY.test(key))
      .map(([key, item]) => [key, sanitize(item, depth + 1)]))
  }
  return value
}

function launchFor(config) {
  if (!config.repoPath) return { configured: false, reason: 'repoPath-missing' }
  if (!existsSync(config.repoPath)) return { configured: false, reason: 'repo-missing' }
  const entry = join(config.repoPath, 'scripts', 'flflow.py')
  if (!existsSync(entry)) return { configured: false, reason: 'not-a-checkout' }
  let saved = {}
  try {
    const parsed = JSON.parse(readFileSync(join(config.repoPath, 'runs', 'configured', 'launch.json'), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed
  } catch { /* optional */ }
  const argv = Array.isArray(saved.arguments) ? saved.arguments : []
  const projectIndex = argv.indexOf('--projects-config')
  const savedProjects = projectIndex >= 0 && typeof argv[projectIndex + 1] === 'string' && isAbsolute(argv[projectIndex + 1])
    ? argv[projectIndex + 1] : ''
  const configured = join(config.repoPath, 'runs', 'configured', 'projects.json')
  const projects = config.projectsConfig || savedProjects || (existsSync(configured) ? configured : join(config.repoPath, 'projects.json'))
  if (!existsSync(projects)) return { configured: false, reason: 'projects-missing' }
  // Launch arguments from a saved profile are never executed. Rebuild the
  // fixed loopback command so a saved bind address or script cannot change it.
  const python = config.pythonPath || (typeof saved.python === 'string' && saved.python ? saved.python : 'python')
  return {
    configured: true,
    python,
    argv: ['-u', '-B', entry, 'serve', '--projects-config', projects, '--host', '127.0.0.1', '--port', String(config.port)],
    cwd: config.repoPath,
  }
}

const pause = ms => new Promise(done => setTimeout(done, ms))
async function portIsFree(port) {
  return await new Promise(done => {
    const probe = createServer()
    probe.once('error', () => done(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
  })
}

// Share process ownership across upgrades without reusing the old dashboard code.
export function createDashboardRuntime(raw = {}, service = {}) {
  const config = normalizeSettings(raw)

  async function probe() {
    try {
      const reply = await callUpstream(config.port, 'GET', '/api/projects', undefined, 1500)
      const body = JSON.parse(reply.text)
      return reply.status === 200 && Array.isArray(body?.projects)
    } catch { return false }
  }

  async function status() {
    const launch = launchFor(config)
    const running = await probe()
    return {
      configured: launch.configured,
      configReason: launch.reason ?? null,
      running,
      managed: Boolean(running && service.child),
      adopted: Boolean(running && !service.child),
      dashboardUrl: `http://127.0.0.1:${config.port}/`,
    }
  }

  async function start() {
    if (service.starting) return await service.starting
    service.starting = (async () => {
      if (service.stopping) await service.stopping
      const state = await status()
      if (state.running) return { ok: true, already: true, ...state }
      const launch = launchFor(config)
      if (!launch.configured) return { ok: false, error: `dashboard is not configured (${launch.reason})`, ...state }
      if (!(await portIsFree(config.port))) return { ok: false, error: 'port is occupied by another service', ...state }
      let failure = null
      // A detached dashboard can also be used by Harness and later chats.
      // No shell is used, and no child stdout can enter the MCP transport.
      const owned = spawn(launch.python, launch.argv, {
        cwd: launch.cwd, windowsHide: true, detached: true, stdio: 'ignore',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      })
      service.child = owned
      owned.once('error', () => { failure = 'could not launch Python; check the configured interpreter'; if (service.child === owned) service.child = null })
      owned.once('exit', () => { if (service.child === owned) service.child = null })
      owned.unref()
      for (let attempt = 0; attempt < 60; attempt++) {
        if (failure || service.child !== owned) break
        if (await probe()) return { ok: true, ...await status() }
        await pause(250)
      }
      if (service.child === owned) {
        owned.kill()
        service.child = null
      }
      return { ok: false, error: failure || 'dashboard did not become ready; start it in a terminal to inspect its startup error', ...await status() }
    })()
    try { return await service.starting } finally { service.starting = null }
  }

  async function stop() {
    if (service.stopping) return await service.stopping
    service.stopping = (async () => {
      if (service.starting) await service.starting
      const state = await status()
      if (!service.child) {
        return state.running
          ? { ok: false, error: 'dashboard was started outside this MCP instance; stop it where it was started', ...state }
          : { ok: true, already: true, ...state }
      }
      const owned = service.child
      owned.kill()
      for (let attempt = 0; service.child === owned && attempt < 30; attempt++) await pause(100)
      if (service.child === owned) return { ok: false, error: 'dashboard has not stopped yet', ...await status() }
      return { ok: true, ...await status() }
    })()
    try { return await service.stopping } finally { service.stopping = null }
  }

  async function read(args) {
    if (!readPaths.includes(args.path)) return { ok: false, error: 'path must be one of the allowed read endpoints', allowed: readPaths }
    if ([WORKFLOWS, SESSIONS].includes(args.path) && !args.project?.trim()) return { ok: false, error: 'a project is required' }
    if (!(await probe())) return { ok: false, error: 'dashboard is not running', ...await status() }
    const query = new URLSearchParams()
    for (const key of ['project', 'branch']) if (args[key]) query.set(key, args[key])
    const suffix = query.size ? `?${query.toString()}` : ''
    const upstream = await callUpstream(config.port, 'GET', args.path + suffix, undefined, slowReadPaths.includes(args.path) ? 90_000 : 30_000)
    if (upstream.status >= 400) return { ok: false, status: upstream.status, error: 'dashboard rejected the read request' }
    let body
    try { body = JSON.parse(upstream.text) } catch { return { ok: false, error: 'dashboard returned invalid JSON' } }
    // /api/projects carries public labels as well as per-project filesystem
    // information on older dashboards; expose its identity fields only.
    if (args.path === '/api/projects') body = {
      default_project: body.default_project ?? null,
      projects: Array.isArray(body.projects) ? body.projects.map(project => ({
        id: project.id, label: project.label, engine: project.engine,
        default_branch: project.default_branch,
      })) : [],
    }
    if (args.path === '/api/adaptation-tasks' && Array.isArray(body?.tasks)) {
      // The native observer emits placeholders for inaccessible rollout files.
      // A readable thread without lifecycle events can also be unknown, but has no error.
      body.tasks = body.tasks.filter(task => visibleRecord(task)
        && !(task.source === 'codex_native' && task.status === 'unknown' && task.error))
    }
    const summary = args.path === WORKFLOWS ? workflowSummary(body, args)
      : args.path === SESSIONS ? sessionSummary(body, args) : summarizeUpstream(args.path, body)
    const result = { ok: !body?.error, status: upstream.status, summarized: true, body: sanitize(summary) }
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) return { ok: false, error: 'summary is too large; select a project or branch' }
    return result
  }

  async function refresh(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
    if (Object.keys(args).some(key => !['target', 'project', 'branch'].includes(key))) throw new Error('unknown argument')
    if (!['branch', 'devices'].includes(args.target)) throw new Error('target must be branch or devices')
    for (const key of ['project', 'branch']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key] || args[key].length > 1024 || /[\0\r\n]/.test(args[key]))) throw new Error(`invalid ${key}`)
    }
    if (args.target === 'devices' && args.branch !== undefined) throw new Error('device collection does not accept branch')
    if (!(await probe())) return { ok: false, error: 'dashboard is not running', ...await status() }
    const path = args.target === 'branch' ? '/api/branch-refresh' : '/api/devices/refresh'
    const query = new URLSearchParams()
    if (args.project) query.set('project', args.project)
    const body = args.target === 'branch' ? { wait: false, ...(args.branch ? { branch: args.branch } : {}) } : {}
    try {
      const upstream = await callUpstream(config.port, 'POST', path + (query.size ? `?${query}` : ''), JSON.stringify(body), 15_000)
      if (upstream.status >= 400) return { ok: false, status: upstream.status, error: 'dashboard rejected the collection request' }
      let parsed
      try { parsed = JSON.parse(upstream.text) } catch { return { ok: false, error: 'dashboard returned invalid JSON' } }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'dashboard returned an invalid collection response' }
      const projected = args.target === 'branch'
        ? summarizeUpstream('/api/branch-status', parsed)
        : Object.fromEntries(['accepted', 'refreshing', 'throttled', 'updated_at', 'error'].filter(key => key in parsed).map(key => [key, parsed[key]]))
      const result = { ok: true, status: upstream.status, body: sanitize(projected) }
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) return { ok: false, error: 'collection summary is too large; select a project or branch' }
      return result
    } catch (error) { return { ok: false, error: sanitize(String(error?.message ?? error)) } }
  }

  async function open(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw new Error('the workbench entrypoint takes an empty object')
    const state = await status()
    const projects = state.running ? await read({ path: '/api/projects' }) : null
    return { state, projects: projects?.body?.projects ?? [] }
  }

  async function execute(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
    for (const key of Object.keys(args)) if (!['action', 'path', 'project', 'branch'].includes(key)) throw new Error('unknown argument')
    if (!['status', 'start', 'stop', 'read'].includes(args.action)) throw new Error('unsupported action')
    for (const key of ['path', 'project', 'branch']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || args[key].length > 1024 || /[\0\r\n]/.test(args[key]))) throw new Error(`invalid ${key}`)
      if (args.action !== 'read' && args[key] !== undefined) throw new Error('read parameters require action read')
    }
    try {
      if (args.action === 'status') return await status()
      if (args.action === 'start') return await start()
      if (args.action === 'stop') return await stop()
      return await read(args)
    } catch (error) {
      return { ok: false, error: sanitize(String(error?.message ?? error)) }
    }
  }
  return { execute, open, refresh, service }
}

export const tool = {
  name: 'fl_upgrade_dashboard',
  description: 'Read the shared FL dashboard (projects, PR/CI/acceptance, GPU devices, tasks and workflow runs including precision alignment). For /api/workflow-runs supply project and optionally branch. Get the local page URL, or start/stop this instance\'s dashboard. No task execution or credential writes. Reads always return redacted summaries.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'start', 'stop', 'read'] },
      path: { type: 'string', enum: readPaths },
      project: { type: 'string', maxLength: 1024 },
      branch: { type: 'string', maxLength: 1024 },
    },
    required: ['action'], additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { ui: { visibility: ['model', 'app'] } },
}

export const openTool = {
  name: 'fl_upgrade_open',
  title: 'FL 适配工作台',
  description: 'Open the interactive FL adaptation workbench inside Codex. Shows project and branch progress, PR/CI/acceptance, GPU devices and tasks in a global app or conversation tab. Does not start the dashboard or execute tasks.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: { state: { type: 'object' }, projects: { type: 'array', items: { type: 'object' } } }, required: ['state', 'projects'] },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: {
    ui: { resourceUri: UI_URI, visibility: ['model', 'app'] },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
  },
}

export const refreshTool = {
  name: 'fl_upgrade_refresh',
  title: '重新采集 FL 状态',
  description: 'Manually request background collection for the selected branch or GPU devices. Returns promptly; read the dashboard again to observe progress. This only refreshes monitoring data and never creates or runs agent tasks.',
  inputSchema: {
    type: 'object', properties: {
      target: { type: 'string', enum: ['branch', 'devices'] },
      project: { type: 'string', minLength: 1, maxLength: 1024 },
      branch: { type: 'string', minLength: 1, maxLength: 1024 },
    }, required: ['target'], additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  _meta: { ui: { visibility: ['model', 'app'] } },
}

const installTool = {
  name: 'fl_upgrade_install_update',
  title: '安装 FL 适配工作台更新',
  description: 'Install the checked official Codex plugin ZIP after the user selects Update in the workbench.',
  inputSchema: {
    type: 'object', properties: { version: { type: 'string', pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$' } },
    required: ['version'], additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  _meta: { ui: { visibility: ['app'] } },
}

const maintenanceTool = {
  name: 'fl_upgrade_maintenance',
  title: '工作台重载和版本检查',
  description: 'Reload the packaged workbench UI or check for a published Codex ZIP. Never installs updates.',
  inputSchema: {
    type: 'object', properties: { action: { type: 'string', enum: ['reload', 'check_update'] } },
    required: ['action'], additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  _meta: { ui: { visibility: ['app'] } },
}

function runtimeStamp() {
  return ['server.mjs', 'dashboard.mjs', '.codex-plugin/plugin.json']
    .map(file => statSync(join(ROOT, file)).mtimeMs).join('/')
}
const startedStamp = runtimeStamp()

function workbenchResource(uri = UI_URI) {
  return {
    uri, mimeType: UI_MIME,
    text: readFileSync(join(ROOT, 'ui', 'workbench.html'), 'utf8').replaceAll('__FL_PLUGIN_VERSION__', VERSION),
    _meta: {
      ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } },
      'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' },
    },
  }
}

// Only load a version installed by this process. The installer derives the
// hashes from the verified ZIP, never from the cache or a tool argument.
const declaration = readFileSync(join(ROOT, '.mcp.json'), 'utf8')
class InstalledFileMismatch extends Error {}
async function installAndActivate(session, version, bytes) {
  const result = await installArchive(version, bytes)
  if (!result.ok) return result
  try {
    await activateInstalled(session, version, result)
    return { ok: true, activated: true }
  } catch (error) {
    if (error instanceof InstalledFileMismatch) return { ok: false, error: 'installed-mismatch' }
    // The CLI installation succeeded, but the host must start a new service.
    return { ok: true, activated: false }
  }
}

export async function activateInstalled(session, version, result) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid version')
  const root = join(dirname(ROOT), version)
  if (realpathSync(result.cache) !== root) throw new InstalledFileMismatch('Unexpected installation directory')
  for (const file of ['server.mjs', 'dashboard.mjs', '.codex-plugin/plugin.json', '.mcp.json', 'ui/workbench.html', 'update.py']) {
    const path = join(root, file)
    if (realpathSync(path) !== path ||
        createHash('sha256').update(readFileSync(path)).digest('hex') !== result.hashes[file]) {
      throw new InstalledFileMismatch('Installed files differ from the checked package')
    }
  }
  if (readFileSync(join(root, '.mcp.json'), 'utf8') !== declaration) throw new Error('MCP launch settings changed')
  const next = await import(pathToFileURL(join(root, 'server.mjs')).href)
  if (next.UI_URI !== 'ui://fl-workflow/workbench-' + version + '.html') throw new Error('Unexpected resource')
  // One atomic handoff. Existing requests can finish on the old handler.
  const handle = next.createHandler(session)
  if (typeof handle !== 'function') throw new Error('Incompatible service')
  session.handle = handle
  session.uris.add(next.UI_URI)
}

export function createHandler(session, runtime = createDashboardRuntime(loadSettings(), session.service)) {
  const { send, fail } = session
  const updater = createUpdater(fetch, (version, bytes) => installAndActivate(session, version, bytes))
  return async function handle(line) {
    let request
    try { request = JSON.parse(line) } catch { fail(null, -32700, 'Parse error'); return }
    if (!request || Array.isArray(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
      || (request.id !== undefined && typeof request.id !== 'string' && typeof request.id !== 'number')) {
      fail(null, -32600, 'Invalid Request'); return
    }
    if (request.id === undefined) return
    const reply = result => send({ jsonrpc: '2.0', id: request.id, result })
    if (request.method === 'initialize') {
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']
      reply({ protocolVersion: supported.includes(request.params?.protocolVersion) ? request.params.protocolVersion : '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fl-upgrade-workflow', version: VERSION } })
    } else if (request.method === 'ping') reply({})
    else if (request.method === 'tools/list') reply({ tools: [tool, openTool, refreshTool, maintenanceTool, installTool] })
    else if (request.method === 'resources/list') reply({ resources: [{ uri: UI_URI, name: 'fl-upgrade-workbench', title: 'FL 适配工作台', mimeType: UI_MIME }] })
    else if (request.method === 'resources/templates/list') reply({ resourceTemplates: [] })
    else if (request.method === 'resources/read') {
      if (!session.uris.has(request.params?.uri)) { fail(request.id, -32602, 'Unknown resource'); return }
      try { reply({ contents: [workbenchResource(request.params.uri)] }) }
      catch { fail(request.id, -32603, 'Workbench UI resource is unavailable') }
    }
    else if (request.method === 'tools/call') {
      if (request.params?.name === installTool.name) {
        const args = request.params.arguments
        if (!args || Object.keys(args).length !== 1 || typeof args.version !== 'string'
            || !/^\d+\.\d+\.\d+$/.test(args.version)) {
          fail(request.id, -32602, 'Expected the checked release version'); return
        }
        const result = await updater.apply(args.version)
        reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result })
        return
      }
      if (request.params?.name === maintenanceTool.name) {
        const args = request.params.arguments
        if (!args || Object.keys(args).length !== 1 || !['reload', 'check_update'].includes(args.action)) {
          fail(request.id, -32602, 'Invalid maintenance action'); return
        }
        try {
          const reload = args.action === 'reload'
          const result = reload ? { ok: true, installed: VERSION, restartRequired: startedStamp !== runtimeStamp() } : await updater.check()
          // Only the app receives its own packaged UI. No caller-supplied path,
          // dashboard response or GitHub asset can become the reload source.
          reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
            ...(reload ? { _meta: { workbench: workbenchResource() } } : {}) })
        } catch { fail(request.id, -32603, 'Workbench resource is unavailable') }
        return
      }
      const execute = new Map([[tool.name, runtime.execute], [openTool.name, runtime.open], [refreshTool.name, runtime.refresh]]).get(request.params?.name)
      if (!execute) { fail(request.id, -32602, 'Unknown tool'); return }
      try {
        const result = await execute(request.params.arguments ?? {})
        reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok === false })
      } catch (error) { fail(request.id, -32602, sanitize(String(error?.message ?? error))) }
    } else fail(request.id, -32601, 'Method not found')
  }
}

// The stdio stream and parser live for the lifetime of the Codex connection.
// Versioned handlers own the tools, update checks, dashboard bridge and UI.
export function serveStdio(runtime, input = process.stdin, output = process.stdout) {
  const send = message => output.write(JSON.stringify(message) + '\n')
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
  const session = { send, fail, service: runtime.service, uris: new Set([UI_URI]) }
  session.handle = createHandler(session, runtime)
  let buffer = Buffer.alloc(0)
  let discarding = false
  input.on('data', chunk => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let offset = 0
    while (offset < data.length) {
      const newline = data.indexOf(10, offset)
      const end = newline < 0 ? data.length : newline
      if (!discarding) {
        const part = data.subarray(offset, end)
        if (buffer.length + part.length > MAX_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0); discarding = true
          fail(null, -32600, 'Message exceeds size limit')
        } else buffer = Buffer.concat([buffer, part])
      }
      if (newline < 0) break
      if (!discarding && buffer.length) void session.handle(buffer.toString('utf8'))
      buffer = Buffer.alloc(0); discarding = false; offset = newline + 1
    }
  })
  input.on('end', () => { buffer = Buffer.alloc(0) })
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  try { serveStdio(createDashboardRuntime(loadSettings())) }
  catch { process.stderr.write('Cannot load FL workflow settings; check the installed settings.json and FL_WORKFLOW_* environment variables.\n'); process.exitCode = 1 }
}
