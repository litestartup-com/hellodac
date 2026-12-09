/** Pulse v3 dispatcher (rewritten 2026-11-21): consume pulse_event and run the pulse cron now. */
import { eq, lte } from 'drizzle-orm'
import type { AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import type { Scheduler } from '../cron/schedule.js'
import { fetchKanbanBoard } from '../board/kanban.js'
import { mergeOnPass } from './auto-merge.js'
import { findSlaBreaches } from './sla.js'
import { flushOutbox } from './notify.js'

export interface DispatcherDeps {
  db: Db
  config: AppConfig
  scheduler: Scheduler
  log: { info: (m: string) => void; warn: (m: string) => void }
  debounceMs?: number
}

export const startEventDispatcher = (deps: DispatcherDeps): (() => void) => {
  const debounce = deps.debounceMs ?? 60_000
  let ticks = 0
  let inFlight = false
  let outboxTicks = 0
  const runTick = async (): Promise<void> => {
    ticks += 1
    deps.log.info(`pulse tick#${ticks} enter`)
    outboxTicks += 1
    if (outboxTicks % 24 === 1) await flushOutbox(deps.db, deps.log)
    try {
      const now = Date.now()
      const due = deps.db
        .select()
        .from(schema.pulseEvent)
        .all()
        .filter((e) => e.consumedAt === null && e.createdAt <= now - debounce)
      if (due.length > 0 || ticks % 20 === 0) deps.log.info(`pulse tick#${ticks} due=${due.length}`)
      if (due.length === 0) {
        if (ticks % 12 === 0) {
          const baseUrl = process.env.KANBAN_BASE_URL ?? ''
          const apiKey = process.env.KANBAN_API_KEY ?? ''
          if (baseUrl !== '' && apiKey !== '') {
            for (const project of Object.values(deps.config.projects ?? {})) {
              const board = await fetchKanbanBoard(baseUrl, apiKey, project.boardId).catch(() => null)
              if (board === null) continue
              const breaches = findSlaBreaches(board.tasks as never[], Date.now())
              if (breaches.length > 0) deps.log.info(`pulse sla sweep: ${breaches.map((b) => `${b.cardId}=${b.kind}(${b.ageMinutes}m)`).join(', ')}`)
            }
          }
        }
        return
      }
      const projects = new Map<string, typeof due>()
      for (const event of due) projects.set(event.project, [...(projects.get(event.project) ?? []), event])
      const cronRows = deps.db.select().from(schema.cron).all()
      for (const [project, events] of projects) {
        const boardId = events[0]?.boardId ?? project
        const kinds = [...new Set(events.map((e) => e.kind))]
        deps.log.info(`pulse project=${project} board=${boardId} kinds=${kinds.join(',')}`)
        if (kinds.includes('card.blocked') || kinds.includes('card.sla')) {
          for (const event of events) {
            if (event.kind !== 'card.blocked' && event.kind !== 'card.sla') continue
            const recentOutbox = deps.db
              .select()
              .from(schema.notificationOutbox)
              .all()
              .some((row) => row.cardId === event.ref && row.kind === event.kind && row.sentAt === null && row.createdAt > Date.now() - 3_600_000)
            if (recentOutbox) continue
            deps.db
              .insert(schema.notificationOutbox)
              .values({ project, cardId: event.ref, kind: event.kind, message: `需要人工：${event.ref}（${event.kind}）`, createdAt: Date.now() })
              .run()
            deps.log.info(`outbox queued: ${event.ref} ${event.kind}`)
          }
          // Per-project manager duty: the manager is the last-resort driver for every project,
          // not only for the board it happens to be looking at.
          const dutyName = `manager-duty:${project}`
          let duty = cronRows.find((c) => c.name === dutyName)
          if (duty === undefined) {
            const prompt = [
              `你是 ${project} 项目的值班经理（看板 ${boardId}）。读全部未完成卡，按项目推动：`,
              '1) todo 超过 5 分钟无人领取：指派或催办；',
              '2) testing 超过 15 分钟无 verdict：先确认 reviewer 能否访问该板（不能就修权限），再催评审；',
              '3) blocked：能修就修好并移回 todo；需要人拍板/改验收的写胶囊“需人工：等谁、等什么”；',
              '4) doing 超过 2 小时无动态：读胶囊，改派或标 blocked；',
              `5) 最后更新 fleet-status-${project}（在飞/待评审/待人工/异常）。`,
            ].join('\n')
            deps.db.insert(schema.cron).values({
              id: dutyName, agentId: 'kanban-brain', name: dutyName, schedule: '*/10 * * * *', timezone: 'UTC',
              prompt, enabled: 1, consecutiveFailures: 0, createdAt: Date.now(), targetRole: null, targetProject: project,
            }).run()
            deps.scheduler.reload()
            duty = deps.db.select().from(schema.cron).all().find((c) => c.name === dutyName)
            deps.log.info(`pulse: created ${dutyName}`)
          }
          if (duty === undefined) {
            duty = cronRows.find((c) => c.name === 'blocked-triage') ?? cronRows.find((c) => c.name === 'duty-call') ?? cronRows.find((c) => c.id === 'duty-call')
          }
          deps.log.info(`pulse blocked -> manager duty-call hit=${duty?.id ?? 'none'}`)
          if (duty !== undefined) {
            try {
              void deps.scheduler.attempt(duty.id, true).catch((error) => deps.log.warn(`pulse blocked manager failed: ${String(error)}`))
              deps.log.info('pulse blocked: manager attempt ok')
            } catch (error) {
              deps.log.warn(`pulse blocked manager failed: ${String(error)}`)
            }
          }
        }
        const roles = kinds.some((k) => k === 'card.testing' || k === 'card.verdict')
          ? ['reviewer', 'worker']
          : ['worker']
        for (const role of roles) {
          const row =
            cronRows.find((c) => c.id === `pulse:${boardId}:${role}`) ??
            cronRows.find((c) => c.name === `pulse ${role} \u00b7 ${boardId}`)
          deps.log.info(`pulse role=${role} hit=${row?.id ?? 'none'}`)
          if (row === undefined) continue
          try {
            void deps.scheduler.attempt(row.id, true).catch((error) => deps.log.warn(`pulse attempt failed ${row.id}: ${String(error)}`))
            deps.log.info(`pulse attempt ok: ${row.id}`)
          } catch (error) {
            deps.log.warn(`pulse attempt failed ${row.id}: ${String(error)}`)
          }
        }
        // Only consume an event when it actually produced movement; otherwise keep it pending with a
        // short backoff so the next tick retries instead of silently giving up (P1 finding 2026-11-21).
        let board = null
        try {
          const baseUrl = process.env.KANBAN_BASE_URL ?? ''
          const apiKey = process.env.KANBAN_API_KEY ?? ''
          if (baseUrl !== '' && apiKey !== '') board = await fetchKanbanBoard(baseUrl, apiKey, boardId)
        } catch {
          board = null
        }
        for (const event of events.filter((e) => e.kind === 'card.edit')) {
          deps.db.delete(schema.cardAttempt).where(eq(schema.cardAttempt.cardId, event.ref)).run()
          deps.log.info(`pulse reset: ${event.ref} (acceptance edited)`)
        }
        if (board !== null) {
          const breaches = findSlaBreaches(board.tasks as never[], Date.now())
          if (breaches.length > 0) deps.log.info(`pulse sla: ${breaches.map((b) => `${b.cardId}=${b.kind}(${b.ageMinutes}m)`).join(', ')}`)
          await mergeOnPass(board.tasks as never[], deps.log, boardId)
        }
        for (const event of events) {
          deps.db.update(schema.pulseEvent).set({ consumedAt: Date.now() }).where(lte(schema.pulseEvent.id, event.id)).run()
        }
        for (const event of events) {
          const card =
            board === null
              ? undefined
              : board.tasks.find((t: { id: string }) => t.id === event.ref)
          const stillTodo = card !== undefined && card.status === 'todo' && (card.assignee_id ?? '') === ''
          if (event.kind === 'card.todo' && stillTodo) {
            deps.db
              .update(schema.pulseEvent)
              .set({ createdAt: Date.now() + 15_000 })
              .where(lte(schema.pulseEvent.id, event.id))
              .run()
          } else {
            deps.db.update(schema.pulseEvent).set({ consumedAt: Date.now() }).where(lte(schema.pulseEvent.id, event.id)).run()
          }
        }
      }
    } catch (error) {
      deps.log.warn(`pulse tick failed: ${String(error)}`)
    }
  }
  const tick = async (): Promise<void> => {
    if (inFlight) return
    inFlight = true
    try {
      await Promise.race([runTick(), new Promise((resolve) => setTimeout(resolve, 10_000))])
    } catch (error) {
      deps.log.warn(`pulse tick crashed: ${String(error)}`)
    } finally {
      inFlight = false
    }
  }
  deps.log.info(`pulse dispatcher: started (debounce ${debounce}ms)`)
  const timer = setInterval(() => void tick(), 5_000)
  void tick()
  return () => clearInterval(timer)
}
