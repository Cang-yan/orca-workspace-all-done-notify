import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { compactWorkspace, notificationTitle } from './titles.mjs'

test('short local and remote titles retain their original text', () => {
  const title = '登录验证 · Demo'
  assert.equal(notificationTitle({ title }).title, title)
  assert.equal(notificationTitle({ title, hostName: 'Build' }).title, '[Build] ' + title)
  assert.equal(compactWorkspace('Atlas / feature/auth'), 'Atlas / feature/auth')
})

test('compact paths keep project and leaf on Unix and Windows, including worktree IDs', () => {
  assert.equal(compactWorkspace('Atlas / repo::/opt/builds/branches/checkout'), 'Atlas / checkout')
  assert.equal(compactWorkspace('C:\\projects\\Atlas / C:\\builds\\branches\\preview'), 'Atlas / preview')
  assert.equal(compactWorkspace('repo::/opt/builds/branches/checkout'), 'checkout')
})

test('truncation preserves grapheme clusters, repeated project names and full titles', () => {
  const paneTitle = 'Atlas ' + '👩🏽‍💻'.repeat(130)
  const workspaceName = 'Atlas'
  const title = paneTitle + ' · Atlas'
  const result = notificationTitle({ paneTitle, workspaceName, title, hostName: 'Remote' })
  assert.equal(result.fullTitle, '[Remote] ' + title)
  assert.equal(result.headline, 'Atlas ' + '👩🏽‍💻'.repeat(77) + '…')
  assert.equal(result.titleContext, 'Atlas · [Remote]')
})

test('sidebar renders escaped full titles and dedicated status and context elements', () => {
  const html = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8')
  const root = {}
  const context = { window: {}, navigator: {}, document: {
    getElementById: id => id === 'root' ? root : null,
    querySelectorAll: () => []
  } }
  runInNewContext(html.split('<script>')[1].split('</script>')[0], context)
  const title = 'A"<b>&' + '长标题'.repeat(100)
  context.render({
    config: { uiLanguage: 'zh-CN' },
    workspaces: [{ id: 'demo', name: title, displayName: 'Atlas', hostName: 'Remote',
      aggregateState: 'attention', unread: true, through: 4,
      panes: [{ title, state: 'blocked', terminalId: 'term"&' }] }],
    history: [{ ...notificationTitle({ title, hostName: 'Remote', workspaceName: 'Atlas' }),
      status: 'delivered', through: 4, unreadIds: ['demo'] }]
  })
  assert.ok(!root.innerHTML.includes('<b>'))
  assert.ok(root.innerHTML.includes('title="A&quot;&lt;b&gt;&amp;' + '长标题'.repeat(100) + '"'))
  assert.match(root.innerHTML, /class="pane-state">需授权/)
  assert.match(root.innerHTML, /class="history-title" title="\[Remote\] A&quot;/)
  assert.match(root.innerHTML, /Atlas · \[Remote\]/)
  assert.match(root.innerHTML, /data-terminal="term&quot;&amp;"/)
  assert.match(root.innerHTML, /data-read="4" data-ws="demo"/)
  assert.match(root.innerHTML, /data-read="4" data-ws=""/)
  assert.equal(root.innerHTML.match(/aria-label="有未读通知，点击标为已读"/g).length, 2)
})
