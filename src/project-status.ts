/**
 * Fleet R9 — project status summary.
 *
 * The board is the truth about work, but a board with eighty cards does not answer "what is
 * happening right now". This module reduces one project's cards to the four numbers an operator
 * actually asks for (in flight / blocked / done today / stalled) plus the few cards behind them.
 *
 * Pure on purpose: the route supplies the cards, the tests supply the clock.
 */

export interface StatusTask {
  id: string
  title: string
  status: string
  assignee_id?: string | null
  verdict?: string | null
  updated?: string | null
  projects?: string[]
}

export interface StatusCard {
  id: string
  title: string
  status: string
  assignee: string | null
  /** Whole minutes since the card last changed; null when it carries no usable timestamp. */
  ageMinutes: number | null
  verdict: string | null
}

export interface ProjectStatus {
  projectId: string
  asOf: string
  counts: {
    total: number
    todo: number
    doing: number
    testing: number
    done: number
    inFlight: number
    blocked: number
    stalled: number
    todayDone: number
  }
  inFlight: StatusCard[]
  blocked: StatusCard[]
  stalled: StatusCard[]
  /** True when nothing is in flight and nothing is blocked: the project is idle, not healthy. */
  idle: boolean
}

export const PROJECT_STATUS_STALL_MINUTES = 240

const MS_MIN = 60_000
const IN_FLIGHT = new Set(['doing', 'testing'])

const sameDay = (iso: string | null | undefined, now: Date): boolean => {
  if (!iso) return false
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return false
  return (
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  )
}

const ageOf = (iso: string | null | undefined, now: number): number | null => {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.round((now - t) / MS_MIN))
}

const toCard = (task: StatusTask, now: number): StatusCard => ({
  id: task.id,
  title: task.title,
  status: task.status,
  assignee: task.assignee_id ?? null,
  ageMinutes: ageOf(task.updated, now),
  verdict: task.verdict ?? null,
})

/** Reduce one project's cards to the status the board cannot answer at a glance. */
export const summarizeProjectStatus = (
  projectId: string,
  tasks: StatusTask[],
  options: { now?: number; stallMinutes?: number } = {},
): ProjectStatus => {
  const nowMs = options.now ?? Date.now()
  const now = new Date(nowMs)
  const stallMinutes = options.stallMinutes ?? PROJECT_STATUS_STALL_MINUTES

  const counts = { total: tasks.length, todo: 0, doing: 0, testing: 0, done: 0, inFlight: 0, blocked: 0, stalled: 0, todayDone: 0 }
  const inFlight: StatusCard[] = []
  const blocked: StatusCard[] = []
  const stalled: StatusCard[] = []

  for (const task of tasks) {
    if (task.status === 'todo') counts.todo++
    else if (task.status === 'doing') counts.doing++
    else if (task.status === 'testing') counts.testing++
    else if (task.status === 'done') counts.done++

    const isBlocked = task.id.startsWith('block-')
    const card = toCard(task, nowMs)

    if (isBlocked) {
      counts.blocked++
      blocked.push(card)
      continue
    }
    if (IN_FLIGHT.has(task.status)) {
      counts.inFlight++
      inFlight.push(card)
      if (card.ageMinutes !== null && card.ageMinutes >= stallMinutes) {
        counts.stalled++
        stalled.push(card)
      }
    }
    if (task.status === 'done' && sameDay(task.updated, now)) counts.todayDone++
  }

  const byAge = (a: StatusCard, b: StatusCard): number => (b.ageMinutes ?? -1) - (a.ageMinutes ?? -1)

  return {
    projectId,
    asOf: new Date(nowMs).toISOString(),
    counts,
    inFlight: inFlight.sort(byAge),
    blocked: blocked.sort(byAge),
    stalled: stalled.sort(byAge),
    idle: counts.inFlight === 0 && counts.blocked === 0,
  }
}
