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

async function harness(t, settings = {}, hosts = [server, guest], focusResult = { focused: true }) {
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
      async focusViaCli(input) { focus.push(input); return focusResult }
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
        worktrees: [{ worktreeId: agents[0]?.worktreeId || workspace, repo: 'App', displayName: 'Demo', agents }]
      })
    }
  })
  t.after(() => c.dispose())
  await c.refresh()
  await c.remote.discover()
  const poll = async () => { await c.remote.pollAll(); await tick() }
  await Promise.all([...c.remote.hosts.values()].map(h => h.pending)); await tick()
  return { c, rows, calls, alerts, focus, localCalls, poll, api }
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
  assert.deepEqual(focus, [{ environment: guest.id, terminalId: 'handle-tab:one', worktreeId: workspace, terminalOnly: true }])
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
    calls.push(args); return { stdout: JSON.stringify({ result: { focus: { navigated: false } } }) }
  } })
  await notifier.focusViaCli({ environment: server.id, terminalId: 'handle', worktreeId: workspace })
  assert.equal(calls.length, 2)
  for (const args of calls) assert.deepEqual(args.slice(-3), ['--environment', server.id, '--json'])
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
  assert.ok(c.getSnapshot().workspaces.every(ws => !ws.unread))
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

const wsFor = (c, hostName) => c.getSnapshot().workspaces.find(ws => ws.hostName === hostName)

test('delivered alerts stay separate across same-ID hosts and an older click cannot read a later alert', async t => {
  const { c, rows, alerts, poll } = await harness(t)
  assert.equal(wsFor(c, 'Guest').unread, false)
  rows.set(guest.id, [agent('blocked')])
  rows.set(server.id, [agent('waiting')])
  await poll()
  const old = alerts.find(alert => alert.focusTarget.environment === guest.id)
  assert.equal(wsFor(c, 'Guest').unread, true)
  assert.equal(wsFor(c, 'Desktop').unread, true)
  rows.set(guest.id, [agent('done', 'tab:one', { mainAgent: { outcome: 'failure' } })])
  await poll()
  assert.equal((await c.focusTarget(old.focusTarget)).focused, true)
  assert.equal(wsFor(c, 'Guest').unread, true)
  assert.equal(c.getSnapshot().history.find(item => item.through === old.focusTarget.through).unreadIds.length, 0)
  const ws = wsFor(c, 'Guest')
  await c.focusTarget({ workspaceId: ws.id, through: ws.through })
  assert.equal(wsFor(c, 'Guest').unread, false)
  assert.equal(wsFor(c, 'Desktop').unread, true)
  rows.delete(server.id)
  await poll()
  const desktop = wsFor(c, 'Desktop')
  assert.equal((await c.focusTarget({ workspaceId: desktop.id })).reason, 'offline')
  assert.equal(wsFor(c, 'Desktop').unread, true)
  await c.markRead({ workspaceId: desktop.id, through: desktop.through })
  assert.equal(wsFor(c, 'Desktop').unread, false)
})

test('WSL chat and Bot folders never reopen a session or fall back to a local name', async t => {
  const { c, rows, poll, focus, localCalls } = await harness(t)
  for (const [worktreeId, reason] of [[workspace, 'wsl'], ['folder:bot', 'folder']]) {
    rows.set(guest.id, [agent('waiting', 'tab:one', { worktreeId, kind: 'chat', terminalHandle: null })])
    await poll()
    const ws = wsFor(c, 'Guest')
    assert.equal((await c.focusTarget({ workspaceId: ws.id })).reason, reason)
    assert.equal(wsFor(c, 'Guest').unread, true)
    assert.equal(focus.length, 0)
    assert.ok(!localCalls.some(([name]) => name === 'workspace.open' || name === 'terminal.focus'))
    await c.markRead({ through: ws.through })
    assert.equal(wsFor(c, 'Guest').unread, false)
  }
})

test('only a unique catalog ID on the exact runtime can open a remote workspace here', async t => {
  const { c, rows, poll, api } = await harness(t)
  rows.set(guest.id, [agent('waiting', 'tab:one', { terminalHandle: null })])
  await poll()
  const ws = wsFor(c, 'Guest')
  const opened = []
  const item = { hostId: 'runtime:' + encodeURIComponent(guest.id), projectId: 'repo', path: '/demo', id: 'mirror' }
  const workspaces = [item, { ...item, hostId: 'local' }]
  api.call = async (name, args) => {
    if (name === 'workspace.list') return { workspaces }
    if (name === 'workspace.open') { opened.push(args); return { opened: true } }
  }
  assert.equal((await c.focusTarget({ workspaceId: ws.id })).focused, false)
  assert.equal(opened.length, 0)
  workspaces[1].id = 'local'
  assert.equal((await c.focusTarget({ workspaceId: ws.id })).focused, true)
  assert.deepEqual(opened, [{ workspaceId: 'mirror' }])
  assert.equal(wsFor(c, 'Guest').unread, false)
})

test('CLI confirms nested focus only, rejects unavailable windows and WSL activation', async () => {
  const calls = []
  let result = { focus: { navigated: true } }
  const notifier = createDesktopNotifier({ orcaCliPath: 'orca', execFile: async (_, args) => {
    calls.push(args)
    return { stdout: JSON.stringify({ result }) }
  } })
  const input = { environment: server.id, worktreeId: workspace }
  assert.equal((await notifier.focusViaCli({ ...input, terminalId: 'handle' })).focused, true)
  assert.equal(calls.length, 1)
  for (const hostWindow of ['none', 'unavailable', 'requested']) {
    result = { hostWindow }
    const response = await notifier.focusViaCli(input)
    assert.equal(response.focused, false)
    assert.equal(Boolean(response.requested), hostWindow === 'requested')
  }
  assert.equal((await notifier.focusViaCli({ ...input, environment: guest.id })).focused, false)
  assert.equal(calls.length, 4)
  notifier.dispose()
})

test('global completion marks its participants separately, and manual history read clears the rest', async t => {
  const { c, rows, poll } = await harness(t, { scope: 'global' })
  for (const state of ['working', 'done']) {
    for (const h of [server, guest]) rows.set(h.id, [agent(state)])
    await poll()
  }
  const item = c.getSnapshot().history[0]
  assert.equal(item.unreadIds.length, 2)
  await c.markRead({ workspaceId: wsFor(c, 'Guest').id })
  assert.equal(wsFor(c, 'Guest').unread, false)
  assert.equal(wsFor(c, 'Desktop').unread, true)
  await c.markRead({ through: item.through })
  assert.equal(wsFor(c, 'Desktop').unread, false)
})

test('requesting a paired host window does not acknowledge the alert', async t => {
  const request = { focused: false, requested: true, remote: true }
  const { c, rows, poll, focus } = await harness(t, {}, [server], request)
  rows.set(server.id, [agent('waiting', 'tab:one', { terminalHandle: null })])
  await poll()
  const ws = wsFor(c, 'Desktop')
  assert.deepEqual(await c.focusTarget({ workspaceId: ws.id }), request)
  assert.deepEqual(focus, [{ environment: server.id, worktreeId: workspace }])
  assert.equal(wsFor(c, 'Desktop').unread, true)
  await c.clearHistory()
  assert.equal(wsFor(c, 'Desktop').unread, false)
})

test('local alerts require confirmed opening and test alerts add no unread dot', async t => {
  const { c, api } = await harness(t, {}, [], { focused: false })
  const target = { workspaceId: 'local' }
  await c.handleAgentStatusChanged({ ...target, paneKey: 'tab:one', state: 'blocked' })
  assert.equal(wsFor(c, 'Local').unread, true)
  assert.equal((await c.focusTarget(target)).focused, false)
  assert.equal(wsFor(c, 'Local').unread, true)
  api.call = async name => ({ opened: name === 'workspace.open' })
  assert.deepEqual(await c.focusTarget(target), { focused: true, via: 'workspace.open' })
  assert.equal(wsFor(c, 'Local').unread, false)
  await c.sendTestNotification()
  assert.equal(wsFor(c, 'Local').unread, false)
})

test('interleaved polls, reversed discovery, unread and reconnect keep hosts, cards and panes stable', async t => {
  const hosts = [server, { ...guest, name: server.name }]
  const { c, rows, poll, focus, localCalls } = await harness(t, {}, hosts)
  const order = () => {
    const { workspaces, hosts } = c.getSnapshot()
    return [hosts.map(h => h.name), workspaces.map(w => [w.id, w.hostName, w.panes.map(p => p.paneKey)])]
  }
  const panes = [agent('working'), agent('working', 'tab:two')]
  for (const h of hosts) rows.set(h.id, panes)
  await poll()
  const initial = order()
  for (let i = 0; i < 8; i++) {
    hosts.reverse()
    await c.remote.discover()
    for (const h of hosts) {
      rows.set(h.id, panes.map(p => ({ ...p, updatedAt: i, lastAssistantMessage: 'message ' + i })).reverse())
      await c.remote.poll(c.remote.hosts.get(h.id))
      assert.deepEqual(order(), initial)
    }
  }
  rows.delete(guest.id)
  await poll()
  assert.deepEqual(order(), initial)
  rows.set(guest.id, [agent('waiting'), panes[1]])
  await poll()
  rows.set(guest.id, panes)
  await poll()
  const unread = c.getSnapshot().workspaces.find(w => w.unread)
  assert.ok(unread)
  assert.deepEqual(order(), initial)
  await c.markRead({ workspaceId: unread.id })
  assert.deepEqual(order(), initial)
  assert.equal(focus.length, 0)
  assert.ok(!localCalls.some(([method]) => ['workspace.open', 'terminal.focus'].includes(method)))
})
