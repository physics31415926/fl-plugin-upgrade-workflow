// Drive the real button handlers and activation effect against a fake local
// host and clock. No browser reload API, profile, or installer is provided.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { setImmediate: flush } = require('node:timers/promises')

const source = readFileSync(path.join(__dirname, '../integrations/dsh-plugin/client.js'), 'utf8')
const check = '/fl-upgrade/update-state?refresh=1'
const install = '/fl-upgrade/self-update'
const probe = '/fl-upgrade/update-state?runtime=1'
const response = data => ({ ok: true, text: async () => JSON.stringify(data) })

function fixture(t, runtime, result = { changed: true, restart: false, to: '2.0.0' }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls = [], stored = new Map(), win = new EventTarget()
  win.sessionStorage = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, v) => stored.set(key, v),
    removeItem: key => stored.delete(key),
  }
  let values = [], effects = [], index, effectIndex
  const React = {
    createContext: () => ({}),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useEffect: (run, deps) => {
      const i = effectIndex++
      if (!effects[i] || deps.some((d, j) => d !== effects[i].deps[j])) {
        effects[i]?.dispose?.()
        effects[i] = { deps, run }
      }
    },
    useState(initial) {
      const n = index++
      const slots = values // a stale async callback still belongs to its old mount
      if (!(n in slots)) slots[n] = typeof initial === 'function' ? initial() : initial
      return [slots[n], v => { slots[n] = typeof v === 'function' ? v(slots[n]) : v }]
    },
  }
  const sandbox = {
    window: win, setTimeout, clearTimeout, AbortController, Event, Date,
    async fetch(url, init) {
      calls.push(url)
      if (url === check) return response({ newer: true, installable: true, latest: { version: '2.0.0' } })
      if (url === install && init.method === 'POST') {
        if (result instanceof Error) throw result
        return response(await result)
      }
      if (url === probe && !init.method) return response(await runtime(init.signal))
      throw Error('Unexpected request: ' + url)
    },
  }
  win.__ModuleLoader__ = { load: ({ factory }) => factory(() => React) }
  function mount() { vm.runInNewContext(source, sandbox) }
  mount()
  function render() {
    index = 0
    effectIndex = 0
    const { UpdateButton, dictFor } = sandbox.__probe
    const tree = UpdateButton({ t: dictFor('en') })
    for (const e of effects) if (e.run) {
      e.dispose = e.run()
      delete e.run
    }
    return tree
  }
  const dispose = () => { effects.forEach(e => e.dispose?.()); effects = []; values = [] }
  t.after(dispose)
  return { calls, render, dispose, stored, denyStorage() {
    Object.defineProperty(win, 'sessionStorage', { get() { throw Error('storage disabled') } })
  }, remount() { dispose(); mount(); return render() }, async start() {
    const initial = render()
    assert.deepEqual(calls, [])
    await initial.props.onClick()
    const update = render()
    assert.match(update.props.title, /can interrupt dashboard tasks/)
    await update.props.onClick()
    return render()
  } }
}

test('waits through route churn and an old host; confirms only the exact target', async t => {
  let reads = 0
  const f = fixture(t, () => {
    if (++reads === 1) throw Error('temporarily unavailable')
    return { installed: reads === 2 ? '1.0.0' : '2.0.0' }
  })
  const pending = tree => assert.match(tree.children[0].props.label, /Waiting.*2\.0\.0/)
  pending(await f.start())
  await flush()
  t.mock.timers.tick(1000)
  await flush()
  pending(f.render())
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(f.render().children[1], 'Plugin host is running 2.0.0')
  t.mock.timers.tick(60_000)
  assert.deepEqual(f.calls, [check, install, probe, probe, probe])
})

test('a stalled probe times out, aborts and offers manual recovery; a late reply cannot undo it', async t => {
  let resolve, signal
  const f = fixture(t, s => { signal = s; return new Promise(r => { resolve = r }) })
  await f.start()
  t.mock.timers.tick(15_000)
  assert.equal(signal.aborted, true)
  resolve({ installed: '2.0.0' })
  await flush()
  assert.match(f.render().children[1], /could not confirm.*Restart Harness/)
  assert.deepEqual(f.calls, [check, install, probe])
  f.render().children[2].props.onClick()
  f.render()
  resolve({ installed: '2.0.0' })
  await flush()
  assert.equal(f.render().children[1], 'Plugin host is running 2.0.0')
  assert.deepEqual(f.calls, [check, install, probe, probe])
})

test('normal remount cancels the old client’s watcher', async t => {
  let signal
  const f = fixture(t, s => { signal = s; return { installed: '1.0.0' } })
  await f.start()
  await flush()
  f.dispose()
  t.mock.timers.tick(60_000)
  assert.equal(signal.aborted, true)
  assert.deepEqual(f.calls, [check, install, probe])
})

test('replacement module recovers only the target and original deadline', async t => {
  const f = fixture(t, () => ({ installed: '1.0.0' }))
  await f.start()
  await flush()
  t.mock.timers.tick(9000)
  assert.deepEqual([...f.stored.keys()], ['@physics31415926/fl-upgrade-workflow:update-activation'])
  assert.deepEqual(JSON.parse([...f.stored.values()][0]), { to: '2.0.0', until: 15_000 })
  assert.match(f.remount().children[0].props.label, /Waiting.*2\.0\.0/)
  t.mock.timers.tick(6000)
  assert.match(f.render().children[1], /could not confirm/)
  assert.equal(f.remount().children[0], 'Check for updates')
  assert.equal(f.stored.size, 0)
  assert.deepEqual(f.calls.filter(u => u !== probe), [check, install])
})

test('replacement mounted before POST returns receives handoff and confirms without reinstalling', async t => {
  let finish
  const f = fixture(t, () => ({ installed: '2.0.0' }), new Promise(r => { finish = r }))
  const pending = f.start()
  await flush()
  assert.deepEqual(f.calls, [check, install])
  f.remount()
  finish({ changed: true, restart: false, to: '2.0.0' })
  await pending
  await flush()
  assert.equal(f.render().children[1], 'Plugin host is running 2.0.0')
  assert.deepEqual(f.calls, [check, install, probe])
})

test('a restart-required install never polls for live activation', async t => {
  const f = fixture(t, null, { changed: true, restart: true, to: '2.0.0' })
  assert.match((await f.start()).children[1], /restart the Harness to run 2\.0\.0/)
  assert.deepEqual(f.calls, [check, install])
})

test('unavailable storage does not prevent a mounted client from checking activation', async t => {
  const f = fixture(t, () => ({ installed: '2.0.0' }))
  f.denyStorage()
  await f.start()
  await flush()
  assert.equal(f.render().children[1], 'Plugin host is running 2.0.0')
})

test('failure remains visible and never begins a runtime probe', async t => {
  const f = fixture(t, null, Error('installer unavailable'))
  const failed = await f.start()
  assert.match(failed.children[1].children[0], /Update failed: installer unavailable/)
  assert.deepEqual(f.calls, [check, install])
})

test('an unchanged install returns to the current-version control without polling', async t => {
  const f = fixture(t, null, { changed: false, installed: '2.0.0' })
  assert.equal((await f.start()).children[0], 'Up to date')
  assert.deepEqual(f.calls, [check, install])
})
