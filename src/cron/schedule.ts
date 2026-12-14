import { randomUUID } from 'node:crypto'
import { Cron } from 'croner'
import { count, desc, eq } from 'drizzle-orm'
import { runnerBudgetForProject, type AppConfig } from '../config.js'
import type { Db } from '../db/index.js'
import { schema } from '../db/index.js'
import type { SessionDriver } from '../session-driver/port.js'
import { isTargetFailure, resolveDispatchTarget } from '../dispatch-target.js'
import { runAgent, type RunInput, type RunOutcome, type RunnerDeps } from '../runner.js'
import type { AgentLifecycle } from '../nodes/agent-lifecycle.js'
import type { PulseGate } from '../pulse-gate.js'
import type { StatusCardResult } from '../status-card.js'
import { activeRunCount } from '../runner.js'
import { USD_TO_MICRO, currentDay, daySpend } from '../usage/store.js'
import { notify } from '../notify.js'

/**
 * Scheduled runs, which is the first thing in this system that spends money
 * while nobody is watching.
 *
 * That single fact decides every rule below.
 *
 * **No catch-up.** A schedule expresses "do this at 08:00", not "do this once
 * per day whenever you notice". If the manager was down for three days, running
 * three weekly reviews back to back at boot produces three near-identical
 * documents and three bills. Missed occurrences are recorded and dropped.
 *
 * **A skip is not a failure.** Three kinds of not-running are counted
 * separately, because they need different responses and only one of them is the
 * job's fault:
 *
 * | situation | counts toward auto-disable | why |
 * | --- | --- | --- |
 * | the turn failed | yes | the job itself is broken |
 * | the agent was busy | no | contention, not a defect; would disable a healthy job |
 * | over the daily budget | no | working exactly as configured |
 *
 * **Nothing fails silently.** Every attempt that does not run leaves a `run` row
 * carrying the reason, because a cron outcome is returned to no caller. Without
 * the row, "it just stopped happening" would be the only symptom.
 */

export interface CronLog {
  info: (msg: string) => void
  warn: (msg: string) => void
  error: (msg: string) => void
}

export interface CronDeps {
  db: Db
  config: AppConfig
  upstreamClients: Map<string, SessionDriver>
  log: CronLog
  clock?: () => number
  /** P4: starts a stopped node through its supervisor and waits for readiness. */
  lifecycle?: AgentLifecycle
  /** P10: zero-token pre-check -- decides whether a pulse has anything to do before waking a model. */
  gate?: PulseGate
  /** P10: deterministic situation card writer (the manager's duty-call runs this instead of a model). */
  statusCards?: (() => Promise<StatusCardResult[]>) | undefined
  /**
   * P10: called when a pulse is skipped as idle. A scheduler tick is the one moment we KNOW there was
   * nothing to do, so it is also the right moment to put the worker to sleep -- waiting for an
   * independently jittered reaper sweep made sleeping a matter of luck (production never slept).
   */
  onIdlePulse?: ((agentId: string) => void) | undefined
  /** Swapped out in tests so the scheduler can be driven without a live upstream. */
  runTurn?: (deps: RunnerDeps, input: RunInput) => Promise<RunOutcome>
}

/** Why an attempt produced no run, or `null` when it did run. */
export type SkipReason = 'disabled' | 'busy' | 'budget' | 'unmeasurable' | 'misconfigured' | 'idle'

export interface CronAttempt {
  cronId: string
  ran: boolean
  skipped: SkipReason | null
  /** Present whether the attempt ran or was recorded as skipped. */
  runId: string | null
  state: 'done' | 'failed' | 'missed' | 'skipped'
  message: string | null
}

/**
 * How many scheduled times fell in a window, capped.
 *
 * The cap exists because `since` can be arbitrarily old -- a schedule left
 * disabled for a year, then enabled -- and enumerating every minute of it at
 * boot would stall startup for a number nobody needs precisely.
 */
export const MISSED_CAP = 100

export const missedBetween = (
  pattern: string,
  timezone: string,
  since: number,
  now: number,
  cap = MISSED_CAP,
): number => {
  // `nextRuns` from an explicit anchor, rather than from the current time, is
  // what makes this answer "what should have happened while we were away".
  const upcoming = new Cron(pattern, { timezone }).nextRuns(cap, new Date(since))
  return upcoming.filter((d) => d.getTime() <= now).length
}

/**
 * Whether a pattern and timezone can actually be scheduled.
 *
 * Called before anything is written, so a typo is rejected at the edit rather
 * than becoming a job that throws on load. Returns the reason, or null when fine.
 */
export const scheduleProblem = (pattern: string, timezone: string): string | null => {
  try {
    const probe = new Cron(pattern, { timezone })
    // A pattern can parse and still never fire again -- `0 0 30 2 *` is the
    // classic. Silently never running is worse than being told now.
    if (probe.nextRun() === null) return 'this pattern has no future run time'
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

type CronRow = typeof schema.cron.$inferSelect

export const pointedPrompt = (cardId: string, base: string, brief?: string | null): string => {
  const head = `本回合目标卡：${cardId}。先读该卡并确认它仍符合领取/评审条件；符合才行动，不符合就报告并结束本回合。`
  if (brief === undefined || brief === null || brief === '') return `${head}\n\n${base}`
  return `${head}\n\n【开工包 · fleet v2】${brief}\n\n${base}`
}

export class Scheduler {
  private readonly jobs = new Map<string, Cron>()
  /**
   * Rows that could not be scheduled, kept as data so the UI can show them.
   *
   * One unschedulable row must not stop the other six from loading, so a broken
   * pattern lands here instead of throwing out of `start`.
   */
  private readonly problems = new Map<string, string>()
  private stopped = false

  constructor(private readonly deps: CronDeps) {}

  private now(): number {
    return (this.deps.clock ?? Date.now)()
  }

  private row(cronId: string): CronRow | undefined {
    return this.deps.db.select().from(schema.cron).where(eq(schema.cron.id, cronId)).all()[0]
  }

  /** A `run` row for an attempt that never reached the upstream. */
  private recordSkip(row: CronRow, state: 'missed', message: string): string {
    const runId = randomUUID()
    const at = this.now()
    this.deps.db
      .insert(schema.run)
      .values({
        id: runId,
        agentId: row.agentId,
        cronId: row.id,
        trigger: 'cron',
        state,
        startedAt: at,
        endedAt: at,
        error: message,
      })
      .run()
    return runId
  }

  /** P10: a run row for "the gate said there is nothing to do"; no model was called. */
  private recordIdle(row: CronRow, reason: string): string {
    const runId = randomUUID()
    const at = this.now()
    this.deps.db
      .insert(schema.run)
      .values({
        id: runId,
        agentId: row.agentId,
        cronId: row.id,
        trigger: 'cron',
        state: 'skipped',
        resultSummary: `skipped (idle): ${reason}`,
        startedAt: at,
        endedAt: at,
      })
      .run()
    return runId
  }

  /**
   * Records what should have happened while the process was not running.
   *
   * `lastRunAt` doubles as "last fire time accounted for" and is advanced to the
   * final missed occurrence, not to now. Advancing it is what stops a second
   * restart from logging the same gap again; using the occurrence rather than
   * now keeps a schedule due in the next few minutes still due.
   */
  private recordMissed(): void {
    const now = this.now()
    const rows = this.deps.db.select().from(schema.cron).where(eq(schema.cron.enabled, 1)).all()
    const v3Dispatch = process.env.FLEET_V3_MODE === 'dispatch'
    for (const row of rows) {
      if (v3Dispatch && row.id.startsWith('pulse:')) continue
      const since = row.lastRunAt ?? row.createdAt
      // A row with neither -- created before migration 6 backfilled zero -- has
      // no meaningful window, and treating epoch 0 as the anchor would report
      // the cap every time.
      if (since <= 0) {
        this.deps.db.update(schema.cron).set({ lastRunAt: now }).where(eq(schema.cron.id, row.id)).run()
        continue
      }
      let count: number
      let last: number | null = null
      try {
        const upcoming = new Cron(row.schedule, { timezone: row.timezone }).nextRuns(MISSED_CAP, new Date(since))
        const passed = upcoming.filter((d) => d.getTime() <= now)
        count = passed.length
        last = passed.length > 0 ? (passed[passed.length - 1] as Date).getTime() : null
      } catch {
        // Reported by `load` below, which is where the operator can act on it.
        continue
      }
      if (count === 0) continue

      const capped = count >= MISSED_CAP
      const message =
        `missed ${capped ? `${MISSED_CAP}+` : count} scheduled run(s) while the manager was not running. ` +
        'Not caught up on purpose: running them now would repeat work and repeat the bill.'
      this.recordSkip(row, 'missed', message)
      this.deps.db
        .update(schema.cron)
        .set({ lastRunAt: last ?? now, lastState: 'missed', lastError: message })
        .where(eq(schema.cron.id, row.id))
        .run()
      this.deps.log.warn(`cron ${row.name}: ${message}`)
    }
  }

  /**
   * The daily ceiling, checked only for unattended runs.
   *
   * A person clicking a button is present and deciding; a schedule firing at
   * 03:00 is not. Gating manual runs on the same number would turn "you are near
   * your budget" into "you cannot use your own tool".
   */
  private budgetBlock(projectId: string | null): { reason: SkipReason; message: string } | null {
    // Fleet P5-7: the schedule's agent carries a project; its budget is that project's runner budget,
    // falling back to the global runner.daily_budget_usd, and the spend is scoped to that project.
    const budget = runnerBudgetForProject(this.deps.config, projectId)
    if (budget === null) return null
    const spent = daySpend(this.deps.db, currentDay(this.now()), projectId)
    if (spent.unpriced > 0) {
      return {
        reason: 'unmeasurable',
        message:
          `${spent.unpriced} usage record(s) today have no configured rate, so today's spend cannot be ` +
          'compared against the daily budget. Refusing to run rather than spending blind -- add the ' +
          "model's rate to the pricing section of manager.config.yaml (the spend page names it).",
      }
    }
    if (spent.costMicroUsd >= budget) {
      return {
        reason: 'budget',
        message:
          `today's spend has reached the daily budget ` +
          `($${(spent.costMicroUsd / USD_TO_MICRO).toFixed(4)} of $${(budget / USD_TO_MICRO).toFixed(2)}). ` +
          'Scheduled runs resume tomorrow; a manual run is still allowed.',
      }
    }
    return null
  }

  /**
   * One attempt at one schedule.
   *
   * `force` is the "run it now" button: it ignores both the enabled flag and the
   * budget, because you asked for this one explicitly and are watching it.
   */
  async attempt(cronId: string, _force = false, opts: { cardId?: string; policyAuthorized?: boolean; cardBrief?: string | null } = {}): Promise<CronAttempt> {
    const row = this.row(cronId)
    if (row === undefined) {
      return { cronId, ran: false, skipped: 'misconfigured', runId: null, state: 'missed', message: 'no such schedule' }
    }

    const skip = (reason: SkipReason, message: string, record = true): CronAttempt => {
      const runId = record ? this.recordSkip(row, 'missed', message) : null
      this.deps.db
        .update(schema.cron)
        .set({ lastState: 'missed', lastError: message, lastRunAt: this.now() })
        .where(eq(schema.cron.id, row.id))
        .run()
      this.deps.log.warn(`cron ${row.name}: ${message}`)
      return { cronId, ran: false, skipped: reason, runId, state: 'missed', message }
    }

    // Re-read rather than trust what was captured at load: the job may have been
    // switched off in the minutes since, and firing it then would ignore the
    // operator's most recent instruction.
    // P10 v3 (I6): the operator's switch is absolute -- force (manual/dispatcher) no longer bypasses it.
    // policyAuthorized: the v3 dispatch policy has already gated this turn (its own switch, windows,
    // budget); the cron row's enabled flag is the LEGACY switch and must not double-gate it.
    if (row.enabled !== 1 && opts.policyAuthorized !== true) {
      return { cronId, ran: false, skipped: 'disabled', runId: null, state: 'missed', message: 'schedule is disabled' }
    }

    // Fleet R3: a row may carry a role selector instead of a fixed agent; resolve it against the
    // live config now, so replacing a node keeps the schedule working.
    const target = resolveDispatchTarget(
      { agentId: row.targetRole ? undefined : row.agentId, role: row.targetRole ?? undefined, project: row.targetProject ?? undefined },
      this.deps.config.agents,
      this.deps.config.roles ?? {},
    )
    if (isTargetFailure(target)) {
      return skip('misconfigured', target.detail)
    }

    // P10: the situation card is computed from the board, not written by a model. The manager's model
    // turn is reserved for real anomalies; the card itself is deterministic and costs no tokens.
    if (row.name === 'duty-call' && this.deps.statusCards !== undefined) {
      try {
        const written = await this.deps.statusCards()
        const runId = randomUUID()
        const at = this.now()
        this.deps.db.insert(schema.run).values({
          id: runId,
          agentId: row.agentId,
          cronId: row.id,
          trigger: 'cron',
          state: 'done',
          resultSummary: `status cards: ${written.map((w) => `${w.cardId}${w.created ? ' (new)' : ''}`).join(', ')}`,
          startedAt: at,
          endedAt: at,
        }).run()
        this.deps.db.update(schema.cron).set({ consecutiveFailures: 0, lastRunAt: at, lastState: 'done', lastError: null }).where(eq(schema.cron.id, row.id)).run()
        this.deps.log.info(`cron ${row.name}: wrote ${written.length} status card(s)`)
        return { cronId, ran: true, skipped: null, runId, state: 'done', message: null }
      } catch (error) {
        this.deps.log.warn(`cron ${row.name}: status card write failed (${String(error)}), falling back to the model`)
      }
    }

    // P10: a pulse with nothing to do costs nothing. Ask the board first (HTTP, no model), and when
    // the answer is "nothing", record a skipped run instead of waking the agent.
    if (this.deps.gate !== undefined && row.id.startsWith('pulse:') && row.targetRole !== null) {
      const project = row.targetProject ?? ''
      const boardId = (this.deps.config.projects ?? {})[project]?.boardId ?? project
      const role = row.targetRole === 'reviewer' ? 'reviewer' : row.targetRole === 'manager' ? 'manager' : 'worker'
      const decision = await this.deps.gate({ role, projectId: project, boardId, agentId: target.agentId })
      if (decision.skip) {
        const runId = this.recordIdle(row, decision.reason)
        this.deps.log.info(`cron ${row.name}: skipped (idle) -- ${decision.reason}`)
        // A worker with nothing to do goes to sleep right here (the manager and the reviewer stay up).
        if (row.targetRole !== 'reviewer' && row.targetRole !== 'manager') this.deps.onIdlePulse?.(target.agentId)
        return { cronId, ran: false, skipped: 'idle', runId, state: 'skipped', message: decision.reason }
      }
    }
    const agent = this.deps.config.agents[target.agentId]
    if (agent === undefined) {
      return skip('misconfigured', `agent "${target.agentId}" is no longer in manager.config.yaml`)
    }
    const upstream = this.deps.upstreamClients.get(agent.endpoint)
    if (upstream === undefined) {
      return skip('misconfigured', `endpoint "${agent.endpoint}" has no upstream client`)
    }

    // P10 v3 (I2): budget applies to manual and forced runs too -- no exemption.
    const blocked = this.budgetBlock(agent.projectId ?? null)
    if (blocked !== null) return skip(blocked.reason, blocked.message)

    const run = this.deps.runTurn ?? runAgent
    // P1: pulses are turns too, so they obey the same per-agent session slots as dispatches. A pulse that
    // arrives while every slot is busy is skipped, not queued behind a running turn.
    // P2: workers/reviewers default to 3 concurrent sessions; the manager gets its own larger pool (10).
    const baseSlots = Math.min(Math.max(Number(process.env.FLEET_SLOTS ?? 3) || 3, 1), 10)
    const slots = agent.id === 'kanban-brain' ? 10 : baseSlots
    if (activeRunCount(agent.id) >= slots) {
      return skip('busy', `all ${slots} session slots are busy; skipping this pulse`)
    }

    // P4: a pulse may be the first thing to touch a worker the idle reaper stopped. Start it, give it the
    // measured ~12s to become ready, and retry once if the first turn still misses.
    if (this.deps.lifecycle !== undefined) {
      const live = await this.deps.lifecycle.ensureLive(agent.id)
      if (live === 'timeout') this.deps.log.warn(`cron ${row.name}: node did not become live in time`)
    }
    const previousSession = this.deps.db
      .select()
      .from(schema.run)
      .where(eq(schema.run.cronId, row.id))
      .orderBy(desc(schema.run.startedAt))
      .limit(1)
      .all()[0]
    // P2b session rotation: an employee session that served many turns gets a fresh session with a
    // summary handoff instead of growing forever. The card capsules + whiteboard re-inject the context,
    // so the rotation is cheap; the node needs no truncation API for this.
    const runCount = this.deps.db
      .select({ n: count() })
      .from(schema.run)
      .where(eq(schema.run.cronId, row.id))
      .all()[0]?.n ?? 0
    const maxTurns = Math.min(Math.max(Number(process.env.FLEET_SESSION_MAX_TURNS ?? 8) || 8, 3), 30)
    const rotate = runCount >= maxTurns && runCount % maxTurns === 0
    let handoff = ''
    if (rotate) {
      const recent = this.deps.db
        .select()
        .from(schema.run)
        .where(eq(schema.run.cronId, row.id))
        .orderBy(desc(schema.run.startedAt))
        .limit(3)
        .all()
        .map((r) => `- ${r.state}: ${String(r.resultSummary ?? r.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}`)
        .join('\n')
      handoff = `【新会话交接】本员工会话已完成 ${runCount} 个回合，按轮次上限轮换新会话。上一会话最近回合摘要：\n${recent || '（无摘要）'}\n\n接新卡前先读项目白板（CONTEXT/INDEX/RULE）与卡胶囊恢复上下文。\n\n`
    }
    const COLD_START = /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|connection refused|aborted due to timeout|operation was aborted/i
    // P2b/token-efficiency: a brief without a card id (the manager patrol delta) is prepended to the
    // base prompt; a pointed card keeps the card+brief composition inside pointedPrompt.
    const pointed = opts.cardId !== undefined ? pointedPrompt(opts.cardId, row.prompt, opts.cardBrief) : row.prompt
    const withBrief = opts.cardId === undefined && (opts.cardBrief ?? '') !== '' ? `${opts.cardBrief}\n\n${row.prompt}` : pointed
    const input = {
      agent,
      upstream,
      prompt: handoff !== '' ? handoff + withBrief : withBrief,
      trigger: 'cron' as const,
      cronId: row.id,
      // The run row records its card so /runs can attribute every dispatch (was null before).
      cardId: opts.cardId ?? null,
      // P10: one session per (agent, project) -- reuse the last successful session of this schedule so
      // the manager/reviewer keep per-project memory instead of starting cold every pulse.
      // P2b: on rotation the previous session is deliberately NOT reused.
      sessionId: rotate ? null : previousSession?.dshSessionId ?? null,
      reuseOf: rotate ? null : previousSession?.id ?? null,
      timeoutMs: this.deps.config.runner.timeoutMs,
      silenceMs: this.deps.config.runner.silenceMs,
    }
    try {
      let outcome = await run(
        { db: this.deps.db, pricing: this.deps.config.pricing, log: this.deps.log },
        input,
      )
      if (outcome.state === 'failed' && COLD_START.test(String(outcome.error ?? ''))) {
        this.deps.log.warn(`cron ${row.name}: cold-start miss, retrying in 12s`)
        await new Promise((resolve) => setTimeout(resolve, 12_000))
        outcome = await run({ db: this.deps.db, pricing: this.deps.config.pricing, log: this.deps.log }, input)
      }
      if (outcome.state === 'done') {
        this.deps.db
          .update(schema.cron)
          .set({ consecutiveFailures: 0, lastRunAt: this.now(), lastState: 'done', lastError: null })
          .where(eq(schema.cron.id, row.id))
          .run()
        this.deps.log.info(`cron ${row.name}: done (${outcome.runId})`)
        notify(this.deps.db, {
          kind: 'cron_done',
          title: `scheduled task finished: ${row.name}`,
          body: outcome.summary ?? '(no output text)',
          // Public-edition trim (DAC v1.0.0): the scheduled-tasks page is gone, so the notice points at the runs page to see this run.
          link: '/runs',
        })
        return { cronId, ran: true, skipped: null, runId: outcome.runId, state: 'done', message: null }
      }
      return this.countFailure(row, outcome.error ?? 'the run failed without a reason', outcome.runId)
    } catch (error) {
      // Hive P5.4: there is no more "agent busy" rejection -- cron runs concurrently like any other turn,
      // with the ceiling set by the host's own limits. The catch here is left with real failures only.
      return this.countFailure(row, error instanceof Error ? error.message : String(error), null)
    }
  }

  /** P10: when this agent's next pulse fires (used to avoid sleeping a node just before a wake). */
  nextRunAtForAgent(agentId: string): number | null {
    let earliest: number | null = null
    for (const [cronId, job] of this.jobs) {
      const row = this.row(cronId)
      if (row === undefined || row.enabled !== 1) continue
      // A pulse names its agent directly; role rows belong to whoever carries that role.
      if (row.agentId !== agentId && row.targetRole === null) continue
      const next = job.nextRun()?.getTime() ?? null
      if (next === null) continue
      if (earliest === null || next < earliest) earliest = next
    }
    return earliest
  }

  /**
   * Counts a real failure and auto-disables at the ceiling.
   *
   * The reason is stored separately from `enabled` so the UI can say the manager
   * did this, and why. A toggle found in the off position with no explanation
   * reads as the operator's own earlier decision.
   */
  private countFailure(row: CronRow, message: string, runId: string | null): CronAttempt {
    const failures = row.consecutiveFailures + 1
    const ceiling = this.deps.config.runner.maxConsecutiveFailures
    // P10: pulses are the fleet's heartbeat -- a transient cold start must never switch one off for good.
    const disable = failures >= ceiling && !row.id.startsWith('pulse:')
    notify(this.deps.db, {
      kind: 'cron_failed',
      title: `scheduled task failed: ${row.name}${disable ? ' (disabled automatically)' : ''}`,
      body: message,
      // Same as above: the /crons page is gone, so the failure detail lives on the runs page for this run.
      link: '/runs',
    })
    this.deps.db
      .update(schema.cron)
      .set({
        consecutiveFailures: failures,
        lastRunAt: this.now(),
        lastState: 'failed',
        lastError: message,
        ...(disable
          ? {
              enabled: 0,
              disabledReason:
                `switched off automatically after ${failures} consecutive failures (pulses are exempt). ` +
                `Last error: ${message}. Fix the cause, then switch it back on.`,
            }
          : {}),
      })
      .where(eq(schema.cron.id, row.id))
      .run()
    if (disable) {
      this.jobs.get(row.id)?.stop()
      this.jobs.delete(row.id)
      this.deps.log.error(`cron ${row.name}: disabled after ${failures} consecutive failures -- ${message}`)
    } else {
      this.deps.log.error(`cron ${row.name}: failed (${failures}/${ceiling}) -- ${message}`)
    }
    return { cronId: row.id, ran: true, skipped: null, runId, state: 'failed', message }
  }

  /** Builds a croner job per enabled row. Unschedulable rows become problems. */
  private load(): void {
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
    this.problems.clear()

    const rows = this.deps.db.select().from(schema.cron).where(eq(schema.cron.enabled, 1)).all()
    // P10 v3: in dispatch mode the event pipeline is the sole driver of pulse rows. The rows stay
    // enabled (they are the operator's per-board switch that v3 admission reads), but the legacy
    // timer must not fire them a second time.
    const v3Dispatch = process.env.FLEET_V3_MODE === 'dispatch'
    for (const row of rows) {
      if (v3Dispatch && row.id.startsWith('pulse:')) {
        this.deps.log.info(`cron ${row.name}: legacy timer disabled (v3 dispatch drives this row)`)
        continue
      }
      const problem = scheduleProblem(row.schedule, row.timezone)
      if (problem !== null) {
        this.problems.set(row.id, problem)
        this.deps.log.error(`cron ${row.name}: cannot be scheduled -- ${problem}`)
        continue
      }
      try {
        const job = new Cron(
          row.schedule,
          {
            timezone: row.timezone,
            // Croner's own overlap guard. The agent lock would catch it too, but
            // only after a wasted session; this stops it a step earlier.
            protect: (active) => {
              this.deps.log.warn(
                `cron ${row.name}: previous run started ${active.currentRun()?.toISOString() ?? 'earlier'} ` +
                  'is still going, so this occurrence was dropped',
              )
            },
            // Without this the timer alone keeps the process alive, which turns a
            // clean shutdown into a hang.
            unref: true,
          },
          () => {
            // Errors are handled inside `attempt`; this guard is for the
            // unexpected, where an unhandled rejection would take the process
            // down and stop every other schedule with it.
            void this.attempt(row.id).catch((error: unknown) => {
              this.deps.log.error(`cron ${row.name}: attempt threw -- ${String(error)}`)
            })
          },
        )
        this.jobs.set(row.id, job)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.problems.set(row.id, message)
        this.deps.log.error(`cron ${row.name}: cannot be scheduled -- ${message}`)
      }
    }

    const budget = this.deps.config.runner.dailyBudgetMicroUsd
    if (this.jobs.size > 0 && budget === null) {
      this.deps.log.warn(
        `${this.jobs.size} schedule(s) are active with no daily budget configured. ` +
          'Auto-disable only catches a job that keeps failing, not one that keeps succeeding expensively. ' +
          'Set runner.daily_budget_usd in manager.config.yaml.',
      )
    }
  }

  start(): void {
    this.stopped = false
    // Before loading, so a gap is reported once against the state the process
    // woke up to rather than racing the first live fire.
    this.recordMissed()
    this.load()
    this.deps.log.info(`cron: ${this.jobs.size} schedule(s) active`)
  }

  /** Rebuilds every job. Called after any edit, since croner has no re-pattern. */
  reload(): void {
    if (this.stopped) return
    this.load()
  }

  stop(): void {
    this.stopped = true
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
  }

  nextRunAt(cronId: string): number | null {
    return this.jobs.get(cronId)?.nextRun()?.getTime() ?? null
  }

  problemFor(cronId: string): string | null {
    return this.problems.get(cronId) ?? null
  }

  activeCount(): number {
    return this.jobs.size
  }
}
