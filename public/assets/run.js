// Fleet R11: read-only transcript of one background run.
//
// Dispatch, cron and hook runs never had a chat row, so the only trace was a one-line summary. This page
// opens /api/runs/:id/transcript, renders it with the small markdown renderer, and while the run is still
// going it subscribes to the live stream. Read-only on purpose: no composer, no prompt box, no cancel.
import { $, esc, setHtml, apiJson, t, loadI18n } from './ui.js'
import { applyChunk, createLiveBuffer, renderEvents } from './transcript.js'

await loadI18n()

const runId = decodeURIComponent(window.location.pathname.split('/').filter(Boolean).pop() ?? '')

const showMessage = (text) => {
  setHtml('transcript-log', `<p class="muted small">${esc(text)}</p>`)
}

const paint = (events) => {
  const html = renderEvents(events, t, esc)
  if (html === '') {
    showMessage(t('runs.transcript.empty'))
    return
  }
  setHtml('transcript-log', html)
}

const paintMeta = (data) => {
  const who = $('transcript-who')
  if (who !== null) who.textContent = `${data.agentName ?? data.agentId} · ${data.trigger} · ${data.state}`
  const meta = $('transcript-meta')
  if (meta !== null) {
    const when = data.startedAt ? new Date(data.startedAt).toLocaleString() : ''
    meta.textContent = [when, data.sessionState ? `session ${data.sessionState}` : '']
      .filter((part) => part !== '')
      .join(' · ')
  }
}

const buffer = createLiveBuffer()
let liveText = null

/** Paint the accumulating live text; the durable read on `done` replaces it with the canonical log. */
const renderLive = (current) => {
  const log = $('transcript-log')
  if (log === null) return
  if (liveText === null) {
    const wrap = document.createElement('div')
    wrap.className = 'transcript-block transcript-live'
    const role = document.createElement('div')
    role.className = 'transcript-role'
    role.textContent = 'live'
    const pre = document.createElement('pre')
    pre.className = 'mono'
    wrap.append(role, pre)
    log.append(wrap)
    liveText = pre
  }
  liveText.textContent = current.text !== '' ? current.text : current.reasoning
  window.scrollTo({ top: document.body.scrollHeight })
}

const load = async () => {
  if (runId === '') {
    showMessage(t('runs.transcript.unavailable'))
    return
  }
  const res = await apiJson(`/api/runs/${encodeURIComponent(runId)}/transcript`)
  if (!res.ok) {
    const reason =
      res.data?.error === 'session_unavailable'
        ? t('runs.transcript.unavailable')
        : String(res.data?.detail ?? t('runs.transcript.unavailable'))
    showMessage(reason)
    return
  }
  const data = res.data
  paintMeta(data)
  paint(Array.isArray(data.events) ? data.events : [])

  if (data.state !== 'running') return
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`)
  source.onmessage = (message) => {
    let frame
    try {
      frame = JSON.parse(message.data)
    } catch {
      return
    }
    if (frame?.kind === 'done') {
      source.close()
      void refresh()
      return
    }
    if (frame?.kind === 'hello') return
    if (frame?.kind === 'chunk') {
      applyChunk(buffer, frame)
      renderLive(buffer)
    }
  }
  source.onerror = () => source.close()
}

const refresh = async () => {
  const res = await apiJson(`/api/runs/${encodeURIComponent(runId)}/transcript`)
  if (!res.ok) return
  paintMeta(res.data)
  paint(Array.isArray(res.data.events) ? res.data.events : [])
}

// Toolbar: transcripts are long, and every tool block is collapsed by default.
const expandButton = $('transcript-expand')
if (expandButton !== null) {
  expandButton.addEventListener('click', () => {
    for (const details of document.querySelectorAll('#transcript-log details')) details.open = true
  })
}
const collapseButton = $('transcript-collapse')
if (collapseButton !== null) {
  collapseButton.addEventListener('click', () => {
    for (const details of document.querySelectorAll('#transcript-log details')) details.open = false
  })
}

load().catch(() => showMessage(t('runs.transcript.unavailable')))
