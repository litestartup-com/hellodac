/**
 * kb 数字分身的心跳 —— 零 token 版（PLAN-20261126 kb 恢复）。
 * 三问/周报/月度的内容全部是看板数据的确定性投影：读板 → 拼文本 → 写卡 + 写 kb-daily 仓库文件。
 * 全程 API 调用，不经过任何模型。开关：FLEET_DAILY_NOTES=1（默认关）。
 */
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import { eq } from 'drizzle-orm'
import type { KanbanTask } from '../board/kanban.js'

export interface NoteDeps {
  db: Db
  /** board api base + key（写每日卡用） */
  baseUrl: string
  apiKey: string
  /** gitea token（写 kb-daily 仓库文件用） */
  giteaToken: string
  giteaBaseUrl?: string
  now?: (() => number) | undefined
  log?: ((message: string) => void) | undefined
}

const KB_BOARD = 'kb'
const KB_DAILY_REPO = 'kb/kb-daily'

/** Shanghai wall-clock parts from an instant. */
export const shanghaiParts = (t: number): { y: number; m: number; d: number; hh: number; mm: number; dow: number } => {
  const s = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(new Date(t))
  const get = (type: string) => Number(s.find((p) => p.type === type)?.value ?? '0')
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return { y: get('year'), m: get('month'), d: get('day'), hh: get('hour'), mm: get('minute'), dow: dowMap[s.find((p) => p.type === 'weekday')?.value ?? 'Sun'] ?? 0 }
}

/** "YYYY-MM-DD" and "MMDD" helpers */
export const fmtDate = (p: { y: number; m: number; d: number }): string =>
  `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`
export const fmtMMDD = (p: { m: number; d: number }): string => `${String(p.m).padStart(2, '0')}${String(p.d).padStart(2, '0')}`

const ids = (tasks: readonly KanbanTask[], status: string): string[] =>
  tasks.filter((t) => t.status === status).map((t) => t.id)

const list = (xs: string[], fallback: string): string => (xs.length === 0 ? fallback : xs.join('、'))

export const composeMorning = (tasks: readonly KanbanTask[], today: string, yesterday: string): string => {
  const doneIds = tasks.filter((t) => t.status === 'done' && (t.updated ?? '').slice(0, 10) === today).map((t) => t.id)
  const todo = ids(tasks, 'todo')
  const blocked = ids(tasks, 'blocked')
  return [
    `昨天完成：${list(tasks.filter((t) => t.status === 'done' && (t.updated ?? '').slice(0, 10) === yesterday).map((t) => t.id), '无')}`,
    `今天计划：${list(todo, '无待办')}`,
    `阻塞：${list(blocked, '无')}`,
  ].join('\n')
}

export const composeNight = (tasks: readonly KanbanTask[], today: string): string => {
  const doneToday = tasks.filter((t) => t.status === 'done' && (t.updated ?? '').slice(0, 10) === today).map((t) => t.id)
  const todo = ids(tasks, 'todo')
  return [
    `今天完成：${list(doneToday, '无')}`,
    `未完成原因：${ids(tasks, 'doing').length > 0 ? `进行中 ${ids(tasks, 'doing').join('、')}` : '无进行中'}`,
    `明天第一件事：${list(todo, '无待办')}`,
  ].join('\n')
}

export const composeWeekly = (tasks: readonly KanbanTask[], weekStart: string): string => {
  const done = tasks.filter((t) => t.status === 'done' && (t.updated ?? '') >= weekStart)
  const blocked = ids(tasks, 'blocked')
  const doing = ids(tasks, 'doing')
  const lines = [
    `本周完成：${done.length} 张卡（${list(done.map((t) => t.id).slice(0, 8), '无')}${done.length > 8 ? '…' : ''}）`,
    `进行中：${list(doing, '无')}`,
    `阻塞：${list(blocked, '无')}`,
  ]
  return lines.join('\n')
}

export const composeMonthly = (tasks: readonly KanbanTask[], monthStart: string): string => {
  const done = tasks.filter((t) => t.status === 'done' && (t.updated ?? '') >= monthStart)
  const blocked = ids(tasks, 'blocked')
  return [
    `上月完成：${done.length} 张卡`,
    `延期/阻塞：${list(blocked, '无')}`,
    `改进建议：数据版不生成主观建议（如需 AI 点评请手动发起）`,
  ].join('\n')
}

/** fire-once guard stored in pulse_state so a restart cannot double-fire the same slot. */
const firedKey = (kind: string, slot: string): string => `daily-note:${kind}:${slot}`

const alreadyFired = (db: Db, key: string): boolean =>
  db.select().from(schema.pulseState).where(eq(schema.pulseState.key, key)).all().length > 0

const markFired = (db: Db, key: string): void => {
  db.insert(schema.pulseState).values({ key, value: 'fired' }).run()
}

/** One tick: fire whichever zero-token note is due right now (morning/night/weekly/monthly). */
export const tickDailyNotes = async (deps: NoteDeps): Promise<string[]> => {
  const now = (deps.now ?? Date.now)()
  const p = shanghaiParts(now)
  const today = fmtDate(p)
  const fired: string[] = []
  const slots: Array<{ kind: string; slot: string; due: boolean }> = [
    { kind: 'morning', slot: today, due: p.hh === 8 && p.mm < 5 },
    { kind: 'night', slot: today, due: p.hh === 22 && p.mm < 5 },
    { kind: 'weekly', slot: today, due: p.dow === 0 && p.hh === 20 && p.mm < 5 },
    { kind: 'monthly', slot: `${p.y}-${String(p.m).padStart(2, '0')}`, due: p.d === 1 && p.hh === 9 && p.mm < 5 },
  ]
  for (const s of slots) {
    if (!s.due) continue
    const key = firedKey(s.kind, s.slot)
    if (alreadyFired(deps.db, key)) continue
    markFired(deps.db, key)
    await fireNote(deps, s.kind, p, today)
    fired.push(s.kind)
  }
  return fired
}

const boardFetch = async (deps: NoteDeps): Promise<KanbanTask[]> => {
  const res = await fetch(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${KB_BOARD}`, {
    headers: { 'x-api-key': deps.apiKey },
  })
  if (!res.ok) throw new Error(`board ${res.status}`)
  const body = (await res.json()) as { tasks?: KanbanTask[]; seq?: number }
  return body.tasks ?? []
}

const boardOp = async (deps: NoteDeps, payload: Record<string, unknown>): Promise<void> => {
  const boardRes = await fetch(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${KB_BOARD}`, { headers: { 'x-api-key': deps.apiKey } })
  const board = (await boardRes.json()) as { seq?: number }
  const res = await fetch(`${deps.baseUrl.replace(/\/+$/, '')}/api/boards/${KB_BOARD}/ops`, {
    method: 'POST',
    headers: { 'x-api-key': deps.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, base_seq: board.seq ?? 0 }),
  })
  if (!res.ok) throw new Error(`op ${String(payload.op)} ${res.status}`)
}

const giteaFile = async (deps: NoteDeps, path: string, content: string): Promise<void> => {
  const base = (deps.giteaBaseUrl ?? 'https://gitea.ohdsh.com').replace(/\/+$/, '')
  const getRes = await fetch(`${base}/api/v1/repos/${KB_DAILY_REPO}/contents/${encodeURIComponent(path)}`, {
    headers: { Authorization: `token ${deps.giteaToken}` },
  })
  const body: Record<string, unknown> = {
    content: Buffer.from(content, 'utf-8').toString('base64'),
    message: `daily note ${path}`,
    branch: 'main',
  }
  if (getRes.ok) {
    const meta = (await getRes.json()) as { sha: string }
    body.sha = meta.sha
  }
  const put = await fetch(`${base}/api/v1/repos/${KB_DAILY_REPO}/contents/${encodeURIComponent(path)}`, {
    method: 'PUT',
    headers: { Authorization: `token ${deps.giteaToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!put.ok) throw new Error(`gitea put ${path} ${put.status}`)
}

const fireNote = async (deps: NoteDeps, kind: string, p: ReturnType<typeof shanghaiParts>, today: string): Promise<void> => {
  const tasks = await boardFetch(deps)
  const yesterday = fmtDate(shanghaiParts((deps.now ?? Date.now)() - 86_400_000))
  if (kind === 'morning') {
    const text = composeMorning(tasks, today, yesterday)
    await boardOp(deps, { op: 'task.add', ref: `daily-${fmtMMDD(p)}-plan`, fields: { id: `daily-${fmtMMDD(p)}-plan`, title: `今日三问 ${today}`, status: 'done', desc: text } })
    await giteaFile(deps, `2026/${String(p.m).padStart(2, '0')}/${fmtMMDD(p)}-log.md`, `# ${today} 早间三问\n\n${text}\n`)
  } else if (kind === 'night') {
    const text = composeNight(tasks, today)
    await boardOp(deps, { op: 'task.set_capsule', ref: `daily-${fmtMMDD(p)}-plan`, fields: { capsule: text } })
    await giteaFile(deps, `2026/${String(p.m).padStart(2, '0')}/${fmtMMDD(p)}-log.md`, `# ${today} 晚间打卡\n\n${text}\n`)
  } else if (kind === 'weekly') {
    const weekStart = fmtDate(shanghaiParts((deps.now ?? Date.now)() - 6 * 86_400_000))
    const text = composeWeekly(tasks, weekStart)
    await boardOp(deps, { op: 'task.add', ref: `weekly-${today}-report`, fields: { id: `weekly-${today}-report`, title: `周报 ${today}`, status: 'done', desc: text } })
  } else {
    const monthStart = `${p.y}-${String(p.m - 1 === 0 ? 12 : p.m - 1).padStart(2, '0')}-01`
    const text = composeMonthly(tasks, monthStart)
    await boardOp(deps, { op: 'task.add', ref: `monthly-${p.y}${String(p.m).padStart(2, '0')}-review`, fields: { id: `monthly-${p.y}${String(p.m).padStart(2, '0')}-review`, title: `月度复盘 ${p.y}-${String(p.m).padStart(2, '0')}`, status: 'done', desc: text } })
  }
  deps.log?.(`daily-note: ${kind} written`)
}

/** Start the zero-token heartbeat; returns a stop function. */
export const startDailyNotes = (deps: NoteDeps): (() => void) => {
  const timer = setInterval(() => {
    void tickDailyNotes(deps).catch((error) => deps.log?.(`daily-note error: ${String(error)}`))
  }, 60_000)
  timer.unref?.()
  deps.log?.('daily-note: zero-token heartbeat armed (08:00 morning / 22:00 night / Sun 20:00 weekly / 1st 09:00 monthly, Asia/Shanghai)')
  return () => clearInterval(timer)
}
