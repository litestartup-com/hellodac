import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyChunk, createLiveBuffer, renderEvent, renderEvents } from './transcript.js'

const t = (key) => key
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

test('R11: the user prompt renders as its own block', () => {
  const html = renderEvent({ kind: 'user', seq: 0, text: '开工令：领卡' }, t, esc)
  assert.match(html, /transcript-user/)
  assert.match(html, /开工令：领卡/)
})

test('R11: an assistant message shows the text and folds the reasoning', () => {
  const html = renderEvent(
    { kind: 'message', seq: 18, text: '读板中', reasoning: '先看 AGENTS.md' },
    t,
    esc,
  )
  assert.match(html, /transcript-assistant/)
  assert.match(html, /读板中/)
  assert.match(html, /<details/)
  assert.match(html, /先看 AGENTS\.md/)
})

test('R11: a tool call shows its name and arguments verbatim', () => {
  const html = renderEvent(
    { kind: 'tool_call', seq: 19, name: 'bash', arguments: '{"command":"pwd && ls -la"}' },
    t,
    esc,
  )
  assert.match(html, /transcript-tool/)
  assert.match(html, /bash/)
  assert.match(html, /pwd &amp;&amp; ls -la/)
})

test('R11: a failed tool result is flagged', () => {
  const html = renderEvent({ kind: 'tool_result', seq: 20, isError: true, text: 'exit 1' }, t, esc)
  assert.match(html, /transcript-result/)
  assert.match(html, /pill-mini warn/)
})

test('R11: turn markers are quiet separators, not fake messages', () => {
  const html = renderEvents(
    [
      { kind: 'turn_start', seq: 6, turn: 1 },
      { kind: 'turn_end', seq: 237, turn: 1, reason: 'interrupted' },
    ],
    t,
    esc,
  )
  assert.equal(html.split('transcript-marker').length - 1, 2)
  assert.match(html, /interrupted/)
})

test('R11: an unknown kind is still shown (never silently dropped)', () => {
  const html = renderEvent({ kind: 'mystery', seq: 99, payload: { a: 1 } }, t, esc)
  assert.match(html, /mystery/)
  assert.match(html, /&quot;a&quot;: 1/)
})

test('R11: text is escaped, and an empty stream renders nothing', () => {
  const html = renderEvent({ kind: 'user', text: '<script>alert(1)</script>' }, t, esc)
  assert.doesNotMatch(html, /<script>/)
  assert.equal(renderEvents([], t, esc), '')
  assert.equal(renderEvents(undefined, t, esc), '')
})

test('R11: live deltas accumulate by kind instead of one block per token', () => {
  const buffer = createLiveBuffer()
  applyChunk(buffer, { kind: 'chunk', chunk: { type: 'reasoning-delta', text: '??' } })
  applyChunk(buffer, { kind: 'chunk', chunk: { type: 'reasoning-delta', text: '??' } })
  applyChunk(buffer, { kind: 'chunk', chunk: { type: 'text-delta', text: '???' } })
  applyChunk(buffer, { kind: 'chunk', chunk: { type: 'text-delta', text: '????' } })
  applyChunk(buffer, { kind: 'chunk', chunk: { type: 'tool-delta', text: 'ignored' } })
  applyChunk(buffer, { kind: 'chunk' })
  assert.equal(buffer.reasoning, '????')
  assert.equal(buffer.text, '???????')
})
