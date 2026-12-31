// Leave final pixel fitting to AppKit and the panel. Bound each part independently
// so a long path or host name cannot consume the whole notification.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function shorten(text, limit, maxUnits = Infinity) {
  let units = 0
  const parts = []
  for (const { segment } of graphemes.segment(text)) {
    units += segment.length
    if (parts.length === limit || units > maxUnits) return parts.slice(0, -1).join('') + '…'
    parts.push(segment)
  }
  return text
}

export function compactWorkspace(label) {
  if (!label) return ''
  if (label.length <= 30) return label
  const leaf = part => part.trim().split(/[\\/]+/).filter(Boolean).at(-1) || part
  const parts = label.split(' / ')
  const workspace = leaf(parts.at(-1))
  if (parts.length === 1) return shorten(workspace, 30)
  const project = leaf(parts[0])
  return project === workspace ? shorten(project, 30) : shorten(project, 16) + ' / ' + shorten(workspace, 18)
}

export function notificationTitle({ title, hostName, workspaceName, paneTitle }) {
  const fullTitle = (hostName ? '[' + hostName + '] ' : '') + title
  const context = workspaceName && !title.includes(workspaceName) ? workspaceName : ''
  const tooltip = context ? fullTitle + '\n' + context : fullTitle
  if (fullTitle.length <= 44 && !/[\r\n]/.test(fullTitle)) {
    return { title: fullTitle, fullTitle: tooltip }
  }

  const workspace = compactWorkspace(workspaceName)
  const host = hostName ? '[' + shorten(hostName, 22) + ']' : ''
  const titleContext = [workspace, host].filter(Boolean).join(' · ')
  // Only strip a suffix we added. A project name can also occur in the session title.
  const suffix = ' · ' + workspaceName
  const subject = workspaceName && title.endsWith(suffix) ? title.slice(0, -suffix.length) : title
  const heading = subject === workspaceName ? workspace : subject.replace(/\s+/g, ' ').trim()
  const headline = shorten(heading, 84)
  const detail = headline === workspace ? host : titleContext
  // Keep the action visible in single-line system notifications and the history.
  const action = paneTitle && subject.startsWith(paneTitle + ' · ') ? subject.slice(paneTitle.length) : ''
  const compact = action ? shorten(paneTitle, 36, 38) + action : shorten(heading, 48, 48)
  return {
    title: [compact, detail].filter(Boolean).join(' · '),
    headline: action ? compact : headline,
    titleContext: detail,
    fullTitle: tooltip
  }
}
