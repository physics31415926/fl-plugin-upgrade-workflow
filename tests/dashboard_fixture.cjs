const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const web = path.resolve(__dirname, '../web');
const {JSDOM, VirtualConsole} = createRequire(path.join(web, 'package.json'))('jsdom');

// Use the shipped HTML and its local bundles, not text fragments of their source.
function mount(t, page, {url, respond, before} = {}) {
  const html = fs.readFileSync(path.join(web, 'templates', page + '.html'), 'utf8');
  const virtualConsole = new VirtualConsole(), errors = [], calls = [], timers = new Map();
  virtualConsole.on('jsdomError', e => { if (!/Not implemented:.*navigation/i.test(e.message)) errors.push(e); });
  const dom = new JSDOM(html, {url, runScripts:'outside-only', pretendToBeVisual:true, virtualConsole});
  const {window} = dom, {document} = window;
  t.after(() => { dom.window.close(); assert.deepEqual(errors.map(e => e.message), []); });
  let id = 0;
  window.setInterval = (fn, ms) => { timers.set(++id, {fn, ms}); return id; };
  window.clearInterval = id => timers.delete(id);
  const dialog = window.HTMLDialogElement.prototype;
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.fetch = async (input, opts = {}) => {
    const url = new URL(String(input), window.location.href);
    const route = url.pathname.replace(/^.*\/api\//, '');
    calls.push({route, url, opts});
    const data = await respond(route, url, opts);
    if (data instanceof Response) return data;
    return Response.json(data);
  };
  before?.(window);
  const scripts = [...document.querySelectorAll('script[src]')];
  assert.ok(scripts.some(s => /assets\/react\//.test(s.src)), page + ': React bundle required');
  for (const script of scripts) {
    const asset = new URL(script.src).pathname.match(/\/assets\/(.+)$/);
    assert.ok(asset && new URL(script.src).origin === window.location.origin, 'expected local asset ' + script.src);
    window.eval(fs.readFileSync(path.join(web, 'assets', asset[1]), 'utf8'));
  }
  const $ = s => document.querySelector(s);
  const fire = (el, type) => el.dispatchEvent(new window.Event(type, {bubbles:true}));
  const change = (el, value, type = 'change') => { assert.ok(el); el.value = value; fire(el, type); };
  const poll = ms => { const entries = [...timers.values()].filter(timer => timer.ms === ms); assert.ok(entries.length, `No ${ms} ms polling timer`); for (const entry of entries) entry.fn(); };
  return {window, document, calls, $, fire, change, poll};
}
async function until(check, label = 'expected page state') {
  const deadline = Date.now() + 3500;
  do { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; }
const project = {id:'sglang',label:'SGLang',engine:'sglang',default_branch:'dev/next',sessions:true};
const backend = {id:'cuda',label:'NVIDIA',integration:{status:'merged'},ci:{status:'passed',scope:'merged-pr',commit:'old'},pr:{number:123,url:'https://github.com/example/plugin/pull/123'}};
function snapshot(overrides={}) { return {branch:project.default_branch,branches:[project.default_branch,'older'],engine:'sglang',head:'new-head',upstream_version:'0.5.18',observed_at:'2024-01-02T03:04:05Z',models:[],modes:[],cases:[],backends:[backend],...overrides}; }
function dashboard(t, page, {status = snapshot(), tasks=[], deleted=[], caps={}, routes={}, url, before}={}) {
  return mount(t,page,{url:url || 'https://fixture.invalid/team/' + (page==='overview'?'':page==='index'?'monitor':page) + '?project=sglang&branch=dev%2Fnext',before, respond(route,u,opts){
    if (Object.hasOwn(routes,route)) return routes[route](u,opts);
    switch (route) {
      case 'capabilities': return {project_id:project.id,engine:project.engine,default_branch:project.default_branch,multi_project:true,sessions:true,...caps};
      case 'projects': return {projects:[project],read_only:!!caps.read_only};
      case 'projects-status': return {projects:[{...project,status,adaptation_tasks:tasks,sessions:tasks}]};
      case 'branch-status': case 'refresh': return status;
      case 'adaptation-tasks': return {tasks};
      case 'codex-sessions': return {sessions:tasks,deleted_sessions:deleted,available:true,providers:{codex:{available:true}}};
      case 'devices': return {devices:[]};
      case 'branches': return {branches:status.branches};
      case 'agent-settings': return {settings:{}};
      default: throw Error('Unexpected request: '+u.href);
    }
  }});
}
module.exports = {mount, dashboard, until, deferred, project, backend, snapshot};
