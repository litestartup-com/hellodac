/**
 * Fleet R11 (C) — session reuse for a card.
 *
 * Each dispatch used to start a fresh DSH session, so a card that came back from review was re-explained
 * from zero: the agent had lost the code it had just written and the reviewer's objections. Continuing
 * the previous session of *the same card and the same agent* keeps that context, and one line of handoff
 * text covers the case where the session is gone or belongs to another node.
 *
 * Deliberately narrow: reuse is per (card, agent), never across cards. A long-lived agent-wide session is
 * a separate decision that needs the context-growth experiment first.
 */

export interface PreviousAttempt {
  id: string
  sessionId: string | null
  state: string
  summary: string | null
  error: string | null
  startedAt: number
}

export interface ReusePlan {
  /** Session to continue. */
  sessionId: string
  /** The run whose session is being continued (audit trail). */
  reuseOf: string
  /** Text prepended to the new prompt so the agent knows what happened last time. */
  handoff: string
}

const HANDOFF_LIMIT = 1200

const oneLine = (text: string | null | undefined): string =>
  (text ?? '').replace(/\s+/g, ' ').trim().slice(0, HANDOFF_LIMIT)

/**
 * Decide whether a previous attempt can be continued.
 *
 * Returns null when there is nothing to continue (no previous run, or it never reached a session);
 * the caller then dispatches a fresh run, which is the pre-existing behaviour.
 */
export const planReuse = (previous: PreviousAttempt | null, now: number = Date.now()): ReusePlan | null => {
  if (previous === null || previous.sessionId === null || previous.sessionId === '') return null
  const hours = Math.max(0, Math.round(((now - previous.startedAt) / 3_600_000) * 10) / 10)
  const outcome = oneLine(previous.error ?? previous.summary ?? '（上一轮没有留下摘要）')
  const handoff = [
    `【上一轮交接】这是同一张卡的续作，会话沿用上一轮（${hours} 小时前，状态 ${previous.state}）。`,
    `上一轮结果：${outcome}`,
    '开始前先自己核对：上一轮改到哪、评审提了什么，再决定继续做还是修正。',
  ].join('\n')
  return { sessionId: previous.sessionId, reuseOf: previous.id, handoff }
}
