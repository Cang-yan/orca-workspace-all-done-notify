import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeWorktreePsRows, resolveOrcaCliPath } from './summary.mjs'
import { resolveTabGroupId } from './tracker.mjs'

const run = promisify(execFile)
const states = new Set(['working', 'waiting', 'blocked', 'done'])
const key = (...parts) => 'remote/' + parts.map(encodeURIComponent).join('/')
export const isRemote = id => typeof id === 'string' && id.startsWith('remote/')

// The same runtime-local identifiers can occur on the Mac, a server and its WSL guest.
// Keep the opaque terminal handle separate: only the issuing runtime can switch it.
function snapshot(host, list, ps) {
  if (!Array.isArray(list?.agents) || !Array.isArray(ps?.worktrees)) throw Error('Incomplete snapshot')
  const { agentRows, worktreeById } = normalizeWorktreePsRows(ps)
  const details = new Map(agentRows.map(row => [row.paneKey, row]))
  const rows = new Map()
  const workspaces = new Map()
  for (const agent of list.agents) {
    const { paneKey, worktreeId, state } = agent
    if (!paneKey || !worktreeId || !states.has(state)) throw Error('Invalid agent')
    const detail = details.get(paneKey)
    if (detail && (detail.state !== state || detail.worktreeId !== worktreeId)) {
      throw Error('Agent changed during sampling')
    }
    const id = key(host.id, worktreeId)
    const info = worktreeById.get(worktreeId)
    workspaces.set(id, {
      id, worktreeId, name: info?.workspace || agent.workspace || worktreeId,
      project: info?.repo || agent.repo, hostId: host.id
    })
    const pane = key(host.id, paneKey)
    rows.set(pane, {
      state, workspaceId: id, worktreeId: id, paneKey: pane,
      rawPaneKey: paneKey, rawSessionId: agent.orcaSessionId,
      stateStartedAt: detail?.stateStartedAt, mainAgent: detail?.mainAgent,
      children: detail?.children, autoReason: detail?.autoReason,
      tabGroupId: resolveTabGroupId(paneKey),
      title: detail?.title || agent.title, agent: agent.agent || detail?.agent,
      terminalId: agent.terminalHandle ? key(host.id, agent.terminalHandle) : null,
      terminalHandle: agent.terminalHandle || null,
      sessionId: agent.orcaSessionId ? key(host.id, agent.orcaSessionId) : null,
      kind: agent.kind, task: detail?.autoReason || agent.task,
      parentPaneKey: detail?.parentPaneKey ? key(host.id, detail.parentPaneKey) : null,
      childOf: detail?.childOf ? key(host.id, detail.childOf) : null,
      updatedAt: agent.updatedAt, lastAssistantMessage: agent.lastAssistantMessage || detail?.lastAssistantMessage,
      repo: agent.repo || info?.repo, workspace: agent.workspace || info?.workspace
    })
  }
  const source = {
    agentRows: [...rows.values()].map(row => ({ ...row, orcaSessionId: row.sessionId })),
    worktreeById: new Map([...workspaces].map(([id, ws]) => [id, worktreeById.get(ws.worktreeId)]))
  }
  return { rows, workspaces, source }
}

export function createRemoteMonitor({ execute = run, onSnapshot, onChange }) {
  const hosts = new Map()
  const abort = new AbortController()
  const cli = resolveOrcaCliPath()
  let discovery
  async function read(args) {
    const { stdout } = await execute(cli, [...args, '--json'], {
      timeout: 10000, maxBuffer: 16 * 1024 * 1024, signal: abort.signal
    })
    const { ok, result } = JSON.parse(stdout)
    if (!ok || !result || result.truncated) throw Error('Unavailable or truncated')
    return result
  }

  function poll(host) {
    if (!host?.present || abort.signal.aborted) return Promise.resolve(false)
    if (host.pending) return host.pending
    const env = ['--environment', host.id]
    // Wait for both commands to exit before starting another pair, even on failure.
    host.pending = Promise.allSettled([
      read(['agent', 'list', ...env]), read(['worktree', 'ps', '--limit', '1000', ...env])
    ]).then(([list, ps]) => {
      if (abort.signal.aborted || !host.present) return false
      let next
      try {
        next = snapshot(host, list.value, ps.value)
      } catch {
        host.online = false
        return false
      }
      const previous = host.rows
      Object.assign(host, next, { online: true })
      onSnapshot(host, previous)
      return true
    }).finally(() => {
      host.pending = null
      if (!abort.signal.aborted) onChange()
    })
    return host.pending
  }

  function discover() {
    if (abort.signal.aborted) return Promise.resolve()
    if (discovery) return discovery
    discovery = read(['host', 'list', '--include-wsl']).then(({ hosts: found }) => {
      if (abort.signal.aborted || !Array.isArray(found)) return
      const current = new Map()
      for (const h of found) {
        if (h.kind !== 'environment' && !(h.kind === 'wsl' && h.id?.startsWith('relayed-wsl:'))) continue
        if (typeof h.id === 'string' && h.id && h.id !== 'local') current.set(h.id, h)
      }
      for (const host of hosts.values()) {
        if (!current.has(host.id)) host.present = host.online = false
      }
      for (const [id, h] of current) {
        const host = hosts.get(id) ?? { id, rows: new Map(), workspaces: new Map() }
        const reconnect = !host.present
        host.present = true
        host.baseName = h.name || id
        hosts.set(id, host)
        if (reconnect) void poll(host)
      }
      // Reserve duplicate labels in first-seen order, including offline hosts.
      const names = new Map()
      for (const host of hosts.values()) {
        const name = host.baseName
        const ordinal = (names.get(name) ?? 0) + 1
        names.set(name, ordinal)
        host.name = ordinal === 1 ? name : name + ' (' + ordinal + ')'
      }
      onChange()
    }).catch(() => {
      // Discovery failure says nothing about previously discovered hosts.
    }).finally(() => { discovery = null })
    return discovery
  }

  function owner(id) {
    return isRemote(id) ? [...hosts.values()].find(host => host.workspaces.has(id)) : undefined
  }
  return {
    hosts, discover, poll, owner,
    pollAll: () => Promise.all([...hosts.values()].map(poll)),
    dispose: () => abort.abort()
  }
}
