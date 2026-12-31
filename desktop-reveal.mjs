import { createRequire } from 'node:module'

// Orca 1.4.326's paired-terminal-desktop-reveal uses this local-only RPC.
// Unlike terminal switch, it cannot fall back to activating the other computer.
// The desktop's reveal-agent-pane renderer also accepts agent-session:<id>.
export function localDesktop() {
  if (process.platform !== 'darwin') return null
  const require = createRequire('/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/package.json')
  if (require('./package.json').version !== '1.4.326') return null
  const { RuntimeClient } = require('./cli/runtime/client.js')
  return new RuntimeClient(undefined, 10000, null, null)
}

export function desktopPane(row) {
  const parts = row.rawPaneKey.split(':')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const [tabId, leafId] = parts
  if (row.kind === 'terminal' && row.terminalHandle) return { tabId, leafId }
  if (row.kind !== 'chat' || !row.rawSessionId) return null
  const id = row.rawSessionId.replace(/^orca_session_id:/, '')
  if (!id || tabId !== 'structured-agent-session-' + id) return null
  return { tabId: 'agent-session:' + id }
}

export async function revealOnMac({ environment, worktreeId, pane, current }, connect = localDesktop) {
  const desktop = connect()
  if (!desktop || desktop.isRemote) return false
  const executionHostId = 'runtime:' + encodeURIComponent(environment)
  const { result } = await desktop.call('session.tabs.listAll', null)
  // The Mac can retain a workspace snapshot even when its local worktree.list
  // explicitly omits the WSL host. Never infer the host from that raw ID alone.
  const matches = result.snapshots.filter(s => s.worktree === worktreeId)
  if (matches.length !== 1 || !current()) return false
  const target = { worktreeId, executionHostId, ...pane }
  const { result: { reveal } } = await desktop.call('terminal.reveal', target)
  return reveal?.navigated === true && reveal.worktreeId === worktreeId &&
    reveal.executionHostId === executionHostId && reveal.tabId === pane.tabId &&
    (reveal.leafId ?? null) === (pane.leafId ?? null)
}
