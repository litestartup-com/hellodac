/** P6: detect cards violating their handling SLA so the manager can take over. */
export interface SlaTask {
  id: string
  status: string
  claimed_at?: number | string | null
  updated?: number | string | null
  verdict?: string | null
}
export type SlaKind = 'todo-unclaimed' | 'testing-no-verdict' | 'doing-stale'
export interface SlaFinding { cardId: string; kind: SlaKind; ageMinutes: number }
export interface SlaLimits { todoMinutes: number; testingMinutes: number; doingMinutes: number }
export const DEFAULT_SLA: SlaLimits = { todoMinutes: 5, testingMinutes: 15, doingMinutes: 120 }
const age = (value: number | string | null | undefined, now: number): number | null => {
  if (value === null || value === undefined) return null
  const at = typeof value === 'number' ? value : Date.parse(value)
  if (Number.isNaN(at)) return null
  return Math.max(0, (now - at) / 60_000)
}
export const findSlaBreaches = (tasks: SlaTask[], now: number, limits: SlaLimits = DEFAULT_SLA): SlaFinding[] => {
  const findings: SlaFinding[] = []
  for (const task of tasks) {
    if (task.status === 'todo') {
      const minutes = age(task.updated, now)
      if (minutes !== null && minutes > limits.todoMinutes) findings.push({ cardId: task.id, kind: 'todo-unclaimed', ageMinutes: Math.round(minutes) })
    } else if (task.status === 'testing') {
      if ((task.verdict ?? '') !== '') continue
      const minutes = age(task.updated, now)
      if (minutes !== null && minutes > limits.testingMinutes) findings.push({ cardId: task.id, kind: 'testing-no-verdict', ageMinutes: Math.round(minutes) })
    } else if (task.status === 'doing') {
      const minutes = age(task.claimed_at ?? task.updated, now)
      if (minutes !== null && minutes > limits.doingMinutes) findings.push({ cardId: task.id, kind: 'doing-stale', ageMinutes: Math.round(minutes) })
    }
  }
  return findings
}
