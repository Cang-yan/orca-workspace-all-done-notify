import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createAllDoneNotifyController } from './index.mjs'
import { buildCliFocusFallbackCommand, createDesktopNotifier } from './notifier.mjs'

const server = { kind: 'environment', id: 'server', name: 'Desktop' }
const guest = { kind: 'wsl', id: 'relayed-wsl:server:wsl%3Aguest', name: 'Guest' }
const workspace = 'repo::/demo'
const agent = (state, paneKey = 'tab:one', extra = {}) => ({
  state, paneKey, worktreeId: workspace, workspace: 'Demo', title: 'Build',
  terminalHandle: 'handle-' + paneKey, orcaSessionId: 'session-' + paneKey, ...extra
})

async function harness(t, settings = {}, hosts = [server, guest]) {
  const rows = new Map(hosts.map(h => [h.id, [agent('done')]]))
  const calls = [], alerts = [], focus = [], localCalls = []
  const api = {
    has: () => true,
    async call(name, args) {
      localCalls.push([name, args])
      if (name === 'settings.get') return { settings: {
        uiLanguage: 'en', settleDelaySeconds: 0, deliveryMode: 'orca', ...settings
      } }
      if (name === 'workspace.list') return { workspaces: [
        { id: 'mirror', hostId: 'runtime:server', status: { state: 'working' } },
        { id: 'local', hostId: 'local', name: 'Demo' }
      ] }
      return null
    }
  }
  const c = createAllDoneNotifyController({ host: api }, {
    attentionDebounceMs: 0,
    fetchRichAgentContext: async () => null,
    notifier: {
      dispose() {},
      async send(input) { alerts.push(input); return { delivered: true } },
      async focusViaCli(input) { focus.push(input); return { focused: true } }
    },
    async remoteExec(cli, args) {
      calls.push(args)
      const json = result => ({ stdout: JSON.stringify({ ok: true, result }) })
      if (args[0] === 'host') return json({ hosts: [...hosts, ...hosts, { kind: 'local' }, { kind: 'ssh' }] })
      const id = args[args.indexOf('--environment') + 1]
      const agents = await rows.get(id)
      if (!agents) throw Error('offline')
      if (agents.truncated) return json({ truncated: true })
      return json(args[0] === 'agent' ? { agents } : {
        worktrees: [{ worktreeId: workspace, repo: 'App', displayName: 'Demo', agents }]
      })
    }
  })
  t.after(() => c.dispose())
  await c.refresh()
  await c.remote.discover()
  const poll = async () => { await c.remote.pollAll(); await tick() }
  await Promise.all([...c.remote.hosts.values()].map(h => h.pending)); await tick()
  return { c, rows, calls, alerts, focus, localCalls, poll }
}

test('explicit environment discovery, no history replay or duplicate runtime events, safe focus', async t => {
  const { c, rows, calls, alerts, focus, poll, localCalls } = await harness(t)
  assert.deepEqual(calls[0], ['host', 'list', '--include-wsl', '--json'])
  assert.equal(calls.length, 5)
  assert.ok(calls.slice(1).every(args => args.includes('--environment')))
  await c.handleAgentStatusChanged({ workspaceListId: 'mirror', ...agent('waiting') })
  assert.equal(alerts.length, 0)
  assert.equal(c.getSnapshot().workspaces.length, 2)
  rows.set(server.id, [agent('working')]); rows.set(guest.id, [agent('blocked')])
  await poll(); await poll(); await c.refresh()
  assert.equal(c.getSnapshot().summary.totalWorking, 1)
  assert.equal(c.getSnapshot().summary.totalAttention, 1)
  assert.equal(alerts.length, 1)
  assert.match(alerts[0].title, /Guest/)
  assert.match(alerts[0].body, /Demo.*approval/)
  rows.set(guest.id, [agent('done', 'tab:one', { lastAssistantMessage: 'Built successfully' })])
  await poll(); await poll()
  assert.equal(alerts.length, 2)
  assert.match(alerts[1].body, /Built successfully/)
  const target = alerts[1].focusTarget
  assert.equal(buildCliFocusFallbackCommand(target, 'orca'), null)
  await c.focusTarget(target)
  assert.deepEqual(focus, [{ environment: guest.id, terminalId: 'handle-tab:one', worktreeId: workspace }])
  rows.delete(guest.id); await poll()
  assert.equal((await c.focusTarget(target)).focused, false)
  assert.ok(!localCalls.some(([name]) => ['terminal.focus', 'terminal.read', 'workspace.open'].includes(name)))
  assert.ok(!localCalls.some(([, args]) => args?.workspaceId === 'mirror'))
})

test('offline, truncated and missing panes do not finish a batch, recovery resumes exactly once', async t => {
  const { c, rows, alerts, poll } = await harness(t)
  rows.set(server.id, [agent('working')]); await poll()
  for (const unavailable of [null, { truncated: true }]) {
    rows.set(server.id, unavailable); await poll()
    assert.equal(c.getSnapshot().workspaces.find(w => w.hostName === 'Desktop').offline, true)
    assert.equal(alerts.length, 0)
  }
  rows.set(server.id, [agent('done')]); await poll(); await poll()
  assert.equal(alerts.length, 1)
  rows.set(server.id, [agent('working')]); await poll()
  rows.set(server.id, []); await poll()
  rows.set(server.id, [agent('done')]); await poll()
  assert.equal(alerts.length, 1)
})

test('manual filter isolates identical panes and split tabs across hosts', async t => {
  const { rows, alerts, poll } = await harness(t)
  rows.set(server.id, [agent('waiting', 'tab:one', { activity: { foldedChild: true } })])
  rows.set(guest.id, [agent('waiting'), agent('working', 'tab:two')]); await poll()
  assert.equal(alerts.length, 1)
  assert.match(alerts[0].title, /Guest/)
  rows.set(server.id, [agent('done')]); rows.set(guest.id, [agent('done'), agent('working', 'tab:two')]); await poll()
  assert.equal(alerts.length, 1)
  rows.set(guest.id, [agent('done'), agent('done', 'tab:two')]); await poll()
  assert.equal(alerts.length, 2)
  assert.match(alerts[1].title, /Guest/)
})

for (const scope of ['global', 'workspace']) {
  test(scope + ' batches across two tabs and two runtimes', async t => {
    const { rows, alerts, poll } = await harness(t, { scope })
    rows.set(server.id, [agent('working'), agent('working', 'other:one')])
    rows.set(guest.id, [agent('working')]); await poll()
    rows.set(server.id, [agent('done'), agent('working', 'other:one')]); await poll()
    assert.equal(alerts.length, 0)
    rows.set(server.id, [agent('done'), agent('done', 'other:one')]); await poll()
    assert.equal(alerts.length, scope === 'global' ? 0 : 1)
    rows.set(guest.id, [agent('done')]); await poll()
    assert.equal(alerts.length, scope === 'global' ? 1 : 2)
    if (scope === 'global') {
      assert.match(alerts[0].body, /Desktop.*Demo.*Guest.*Demo/)
      assert.equal(alerts[0].focusTarget, null)
    }
  })
}

test('a stalled runtime does not serialize local events or another runtime', async t => {
  const hosts = [server]
  const { c, rows, alerts } = await harness(t, {}, hosts)
  let release
  rows.set(server.id, new Promise(resolve => { release = resolve }))
  const pending = c.remote.pollAll()
  hosts.push(guest)
  rows.set(guest.id, [agent('waiting')])
  await c.remote.discover()
  await c.handleAgentStatusChanged({ workspaceId: 'local', ...agent('blocked') })
  await tick()
  assert.equal(alerts.length, 2)
  release([]); await pending
})

test('remote terminal and fallback workspace commands both target the issuing environment', async () => {
  const calls = []
  const notifier = createDesktopNotifier({ orcaCliPath: 'orca', execFile: async (_, args) => {
    calls.push(args); return { stdout: JSON.stringify({ result: { navigated: false } }) }
  } })
  await notifier.focusViaCli({ environment: guest.id, terminalId: 'handle', worktreeId: workspace })
  assert.equal(calls.length, 2)
  for (const args of calls) assert.deepEqual(args.slice(-3), ['--environment', guest.id, '--json'])
  notifier.dispose()
})

test('later completion timestamp handles a short turn but metadata edits are silent', async t => {
  const { rows, alerts, poll } = await harness(t)
  const done = (stateStartedAt, updatedAt) => agent('done', 'tab:one', {
    stateStartedAt, updatedAt, mainAgent: { outcome: 'success' }
  })
  rows.set(server.id, [done(10, 10)])
  await poll()
  rows.set(server.id, [done(10, 20)])
  await poll()
  assert.equal(alerts.length, 0)
  rows.set(server.id, [done(30, 30)])
  await poll()
  await poll()
  assert.equal(alerts.length, 1)
})

test('same-name hosts remain distinct, paused and disabled attention settings are respected', async t => {
  const { rows, alerts, c, poll } = await harness(t, { paused: true, notifyOnAttention: false },
    [server, { ...guest, name: server.name }])
  assert.equal(new Set(c.getSnapshot().workspaces.map(w => w.hostName)).size, 2)
  rows.set(guest.id, [agent('waiting')])
  await poll()
  assert.equal(c.getSnapshot().history.length, 0)
  rows.set(guest.id, [agent('done')])
  await poll()
  assert.equal(c.getSnapshot().history[0].status, 'paused')
  assert.equal(alerts.length, 0)
})

test('a removed WSL host stays offline until rediscovery and resumes without replay', async t => {
  const hosts = [server, guest]
  const { c, rows, alerts, poll } = await harness(t, {}, hosts)
  rows.set(guest.id, [agent('working')])
  await poll()
  hosts.pop()
  await c.remote.discover()
  rows.set(guest.id, [agent('done')])
  await poll()
  assert.equal(alerts.length, 0)
  assert.equal(c.getSnapshot().hosts[1].online, false)
  hosts.push(guest)
  await c.remote.discover()
  await poll()
  assert.equal(c.getSnapshot().hosts[1].online, true)
  assert.equal(alerts.length, 1)
})

test('long remote titles keep the full session in history and workspace context in alerts', async t => {
  const { rows, alerts, c, poll } = await harness(t, { overlayPosition: 'bottom-right' })
  const title = '修复搜索结果'.repeat(25) + 'SearchResultsComponent'.repeat(10)
  rows.set(guest.id, [agent('waiting', 'tab:one', { title })])
  await poll()
  rows.set(guest.id, [agent('done', 'tab:one', { title })])
  await poll()
  assert.equal(alerts.length, 2)
  assert.match(alerts[0].title, /Needs input/)
  for (const alert of alerts) {
    assert.match(alert.headline, /^修复搜索/)
    assert.match(alert.titleContext, /App \/ Demo.*Guest/)
    assert.ok(alert.fullTitle.includes(title))
    assert.equal(alert.overlayPosition, 'bottom-right')
    assert.equal(alert.focusTarget.environment, guest.id)
  }
  assert.deepEqual(c.getSnapshot().history.map(item => item.fullTitle), alerts.map(a => a.fullTitle).reverse())
})
