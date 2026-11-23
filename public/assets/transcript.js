// @ts-check
// Fleet R11: pure rendering of a run transcript.
//
// The node's history events are a flat, kind-tagged stream (approval_policy / user / turn_start /
// message / tool_call / tool_result / turn_end). Keeping the mapping pure means it can be tested in
// node against the real shapes, and run.js stays a thin fetch-and-paint shell.
import { mdToHtml } from './markdown.js'

const ROLE = {
  user: '指令',
  message: '回复',
  tool_call: '命令',
  tool_result: '输出',
  approval_policy: '审批',
  turn_start: '开始',
  turn_end: '结束',
}

/**
 * One event → one block of HTML.
 * @param {any} item
 * @param {(key: string, vars?: Record<string, string>) => string} t
 * @param {(s: string) => string} esc
 * @returns {string}
 */
export const renderEvent = (item, t, esc) => {
  const kind = String(item?.kind ?? item?.event ?? 'event')
  const text = (value) => esc(String(value ?? ''))

  switch (kind) {
    case 'user':
      return `<div class="transcript-block transcript-user">
        <div class="transcript-role">${text(ROLE.user)}</div>
        <div class="transcript-text md">${mdToHtml(item.text ?? '')}</div>
      </div>`

    case 'message': {
      const reasoning =
        typeof item.reasoning === 'string' && item.reasoning !== ''
          ? `<details class="transcript-reasoning"><summary>思考过程</summary><pre class="mono">${text(item.reasoning)}</pre></details>`
          : ''
      const body =
        typeof item.text === 'string' && item.text.trim() !== ''
          ? `<div class="transcript-text md">${mdToHtml(item.text)}</div>`
          : ''
      return `<div class="transcript-block transcript-assistant">
        <div class="transcript-role">${text(ROLE.message)}</div>
        ${body}${reasoning}
      </div>`
    }

    case 'tool_call': {
      const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? '', null, 2)
      const name = String(item.name ?? 'tool')
      return `<details class="transcript-block transcript-tool">
        <summary><span class="transcript-role-inline">${text(ROLE.tool_call)}</span> <code>${text(name)}</code></summary>
        <pre class="mono">${text(args)}</pre>
      </details>`
    }

    case 'tool_result': {
      const flag = item.isError === true ? ' <span class="pill-mini warn">error</span>' : ''
      const body = String(item.text ?? '')
      const preview = body.replace(/\s+/g, ' ').slice(0, 120)
      return `<details class="transcript-block transcript-result">
        <summary>${text(ROLE.tool_result)}${flag} <span class="muted small">${text(preview)}</span></summary>
        <pre class="mono">${text(body)}</pre>
      </details>`
    }

    case 'turn_start':
      return `<div class="transcript-marker"><span class="transcript-role-inline">${text(ROLE.turn_start)}</span> 第 ${text(item.turn ?? '?')} 轮</div>`

    case 'turn_end':
      return `<div class="transcript-marker"><span class="transcript-role-inline">${text(ROLE.turn_end)}</span>${item.reason ? ` · ${text(item.reason)}` : ''}</div>`

    case 'approval_policy':
      return `<div class="transcript-marker"><span class="transcript-role-inline">${text(ROLE.approval_policy)}</span> ${text(item.policy ?? '')}</div>`

    default:
      return `<details class="transcript-block transcript-unknown">
        <summary>${text(kind)}</summary>
        <pre class="mono">${text(JSON.stringify(item, null, 2))}</pre>
      </details>`
  }
}

/**
 * The whole stream → HTML. Empty input yields an empty string so the caller owns the empty state.
 * @param {any[]} events
 * @param {(key: string, vars?: Record<string, string>) => string} t
 * @param {(s: string) => string} esc
 * @returns {string}
 */
export const renderEvents = (events, t, esc) => {
  if (!Array.isArray(events) || events.length === 0) return ''
  return events.map((item) => renderEvent(item, t, esc)).join('\n')
}

/**
 * Live delta buffer (Fleet R11).
 *
 * The stream emits token-sized `chunk` frames (`reasoning-delta`, `text-delta`, ...). Rendering one block
 * per chunk would produce hundreds of nodes per turn, so deltas accumulate into a buffer and the page
 * paints that buffer; the canonical history replaces it once the run reports `done`.
 * @returns {{ text: string, reasoning: string }}
 */
export const createLiveBuffer = () => ({ text: '', reasoning: '' })

/**
 * Fold one chunk frame into the buffer. Unknown chunk types are ignored rather than dumped: a stream that
 * renders its own envelope is noise, and the durable transcript covers anything the buffer drops.
 * @param {{ text: string, reasoning: string }} buffer
 * @param {any} frame
 * @returns {{ text: string, reasoning: string }}
 */
export const applyChunk = (buffer, frame) => {
  const chunk = frame?.chunk ?? null
  if (chunk === null || typeof chunk.text !== 'string') return buffer
  const type = String(chunk.type ?? '')
  if (type.includes('reasoning')) buffer.reasoning += chunk.text
  else if (type.includes('text') || type === 'content' || type === 'content-delta') buffer.text += chunk.text
  return buffer
}
