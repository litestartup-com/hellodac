/**
 * Fleet P1 — self-serve pulses.
 *
 * The architecture note (hive/plans/plan-worker-session-architecture.md) turns the fleet from
 * "the manager dispatches work" into "each agent wakes up and claims its own work": the manager only
 * supervises. That needs a pulse: a cron row per (project, role) that wakes the agent with a short,
 * generic instruction, derived from the projects in the config.
 *
 * Two constraints shape the implementation:
 *  - `cron.agent_id` has a foreign key to `agent(id)`, so a row must name a real agent even though the
 *    scheduler re-resolves the role at fire time (R3). We resolve one at creation time and keep the
 *    selector too, so a replacement node is picked up on the next fire.
 *  - Jitter: ten projects waking on the same minute would stampede the board and the model endpoint.
 *    The minute offset is derived from the project id, so it is stable across restarts.
 */
import { eq } from 'drizzle-orm'
import type { AppConfig } from './config.js'
import type { Db } from './db/index.js'
import { schema } from './db/index.js'
import { isTargetFailure, resolveDispatchTarget } from './dispatch-target.js'

export type PulseRole = 'worker' | 'reviewer' | 'manager'

export interface PulseSpec {
  id: string
  name: string
  role: PulseRole
  project: string
  /** Cron expression with the project's stable minute offset baked in. */
  schedule: string
  prompt: string
  /** creation-time enabled state (manager rows start off; the operator/policy decides later) */
  enabled?: number | undefined
}

/** Stable 0–9 minute offset: the same project always wakes at the same minute. */
export const pulseOffset = (project: string, role: PulseRole): number => {
  let hash = 0
  for (const ch of `${project}:${role}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % 10
}

/** Worker pulse: continue your own card, or claim one, then work it and checkpoint. Never dispatch. */
export const workerPulsePrompt = (project: string, boardId: string): string => `[脉冲·自领卡] 项目 ${project}｜看板 ${boardId}

1. 先看你名下正在做的卡（doing 且 assignee 是你）：有就继续它，开工前读它的 capsule（没有 capsule 就先写一个再干）。一次只做一张。
2. 没有自己的 doing 卡时，读看板找 status=todo 且无 assignee 的卡，按 **优先级 priority（P0→P3，缺省 P2）→ 模块 module（优先接你上一卡所在模块的队头）→ id 最小** 领一张（用 task.claim，会自动进 doing）。
3. 也没有可领的：回复「空闲」并结束，不要建卡、不要派工、不要动别人的卡。
4. 你名下的 doing 卡 ≥ 1 时不要再领新卡（WIP=1，一员工一卡）。
5. 干活过程中：每完成一个可验证步骤、或最长每 20 分钟，用 task.set_capsule 更新这张卡的胶囊：
   任务 / 状态 / 决定 / 改动（分支+commit+未提交摘要）/ 环境 / 下一步 / 坑 / 未决。只写结构化摘要，不贴 transcript，不写密钥。
6. 做完：推分支、开 PR、把卡移到 testing（verdict 由 reviewer 写，你不要写）。挂 PR 链接用 task.link_ext，
   fields 必须写 {pr_url: "https://..."}——引擎只读 pr_url 字段；不要用 {url,label} 这种写法。
7. 确实做不了（缺权限/上游依赖没完成/验收需要人拍板）：把卡移 blocked，并在胶囊写清楚 blocked_reason
   （等谁、等什么；我已试过什么）。禁止停在 doing 空转，禁止静默跳过。
8. 规则：不合并 PR、不改别人卡、不动其它项目、不把密钥写进任何文件或卡片；ops 列的运营卡（fleet-status-*、backup-* 等）不领不动。
9. 开工纪律（省 token）：接新卡前，先把上一张卡的最终结论补进它的胶囊（一句话：做完/没做完+原因）；开工先读项目仓库里的 CONTEXT/INDEX/RULE 再动手，不要靠翻历史。`

/** Reviewer pulse: claim, review, and on pass merge (rebase) and close the card — pulse v3 §3.2. */
export const reviewerPulsePrompt = (project: string, boardId: string): string => `[脉冲·自评审] 项目 ${project}｜看板 ${boardId}

1. 读看板 ${boardId}：找 status=testing 且 verdict 为空的卡，按 **优先级 priority（P0→P3，缺省 P2）→ id 最小** 接队头一张；一次只接一个（测试并发 1）。认领：写 reviewed_at（task.claim 或等价 op）。
2. 没有可评审的：回复「空闲」并结束。
3. 只读评审：读 diff、跑只读检查，对照 acceptance 逐条给结论。
4. verdict=pass：写 verdict（通过理由）→ 若 PR 是草稿先摘草稿 → 用 gitea API 合并该 PR（rebase，Do=rebase）→
   合并成功：把卡移到 done，合并的 commit 写进胶囊；
   合并失败（冲突/CI 失败/无权限）：把卡移到 blocked，胶囊写 blocked_reason（等谁、等什么、失败详情）并通知，绝不强行合并。
   若卡上没有 open PR（内容已合并或纯文档修订）：pass 后直接移 done，胶囊写明依据，不要卡住找 PR。
5. verdict=fail：写 verdict（fail：文件:行 + 修法）→ 把卡移回 doing，并通知该卡 worker 返工。
6. 规则：禁止无理由合并、禁止给自己写的卡评审、不改代码、不派工。`

/** Manager pulse: the blocked column's first responder — pulse v3 §3.3 (5 分钟接手、30 分钟结论). */
export const managerPulsePrompt = (project: string, boardId: string): string => `[脉冲·值班经理] 项目 ${project}｜看板 ${boardId}

1. 读看板：找 status=blocked 的卡，按进 blocked 时间最早的先处理。本回合目标是推进 blocked 卡。
2. 逐张判断：
   a) 环境/凭据/节点/工作区问题，或你能修的：自己修好 → 胶囊写「已修：…」→ 把卡移回 todo（或 doing，视情况）；
   b) 需要人拍板/改验收/等外部（PO、上游、第三方）：胶囊写「需人工：等谁、等什么；我已试过什么」→ 卡保持 blocked → 通知；
   c) 卡本身是假需求/已被后续卡取代：写结论 → 移 done 或请求关卡（按验收）。
3. 一张 blocked 卡 5 分钟内必须接手、30 分钟内必须给出上述 a/b/c 之一的结论并留痕。
4. 规则：不合并 PR、不改别人卡、不把密钥写进任何文件或卡片；ops 列的运营卡（fleet-status-*、backup-* 等）不是 blocked 卡，跳过不处理。`

/** The pulse rows a config implies: per project — 2 worker employees + 1 reviewer + 1 manager (fleet v2). */
export const pulseSpecs = (config: AppConfig): PulseSpec[] => {
  const specs: PulseSpec[] = []
  for (const [projectId, project] of Object.entries(config.projects ?? {})) {
    const boardId = project.boardId
    for (const role of ['worker', 'reviewer', 'manager'] as const) {
      const offset = pulseOffset(projectId, role)
      // Fleet v2: 员工 = 常驻会话。每个 worker 两名员工（最小 & 默认 2），各有自己的 pulse 行 = 自己的会话。
      const employees = role === 'worker' ? 2 : 1
      for (let e = 1; e <= employees; e++) {
        const id = role === 'worker' ? `pulse:${projectId}:worker:${e}` : `pulse:${projectId}:${role}`
        specs.push({
          id,
          name: role === 'worker' ? `pulse worker ${e} · ${projectId}` : `pulse ${role} · ${projectId}`,
          role,
          project: projectId,
          schedule: `${(offset + e - 1) % 10}-59/10 * * * *`,
          prompt:
            role === 'worker' ? workerPulsePrompt(projectId, boardId) : role === 'reviewer' ? reviewerPulsePrompt(projectId, boardId) : managerPulsePrompt(projectId, boardId),
          /** rows start enabled: in dispatch mode the legacy timer skips pulse:* rows (rc3),
           *  and v3's attempt() requires the row to be on. In legacy mode they behave like any schedule. */
          enabled: 1,
        })
      }
    }
  }
  return specs
}

export interface PulseSyncResult {
  created: string[]
  updated: string[]
  /** Pulses that could not be created because no agent carries that role for that project yet. */
  skipped: Array<{ id: string; reason: string }>
  /** Fleet v2: legacy single worker rows renamed to employee 1. */
  renamed: string[]
}

/**
 * Create missing pulse rows and refresh their prompt/schedule. Operator state is preserved: a pulse
 * the operator disabled stays disabled, and failure counters are left alone.
 */
export const ensurePulses = (db: Db, config: AppConfig, now: number = Date.now()): PulseSyncResult => {
  const created: string[] = []
  const updated: string[] = []
  const skipped: Array<{ id: string; reason: string }> = []
  const renamed: string[] = []

  // Fleet v2: the legacy single worker row becomes employee 1 (same id space, keeps its state).
  for (const projectId of Object.keys(config.projects ?? {})) {
    const old = `pulse:${projectId}:worker`
    const first = `pulse:${projectId}:worker:1`
    const existsOld = db.select().from(schema.cron).where(eq(schema.cron.id, old)).get()
    const existsFirst = db.select().from(schema.cron).where(eq(schema.cron.id, first)).get()
    if (existsOld !== undefined && existsFirst === undefined) {
      db.update(schema.cron).set({ id: first }).where(eq(schema.cron.id, old)).run()
      renamed.push(old)
    }
  }

  for (const spec of pulseSpecs(config)) {
    const target = resolveDispatchTarget(
      { role: spec.role, project: spec.project },
      config.agents,
      config.roles ?? {},
    )
    if (isTargetFailure(target)) {
      skipped.push({ id: spec.id, reason: target.detail })
      continue
    }

    const existing = db.select().from(schema.cron).where(eq(schema.cron.id, spec.id)).all()[0]
    if (existing === undefined) {
      db.insert(schema.cron)
        .values({
          id: spec.id,
          agentId: target.agentId,
          targetRole: spec.role,
          targetProject: spec.project,
          name: spec.name,
          schedule: spec.schedule,
          timezone: 'Asia/Shanghai',
          prompt: spec.prompt,
          enabled: spec.enabled ?? 1,
          consecutiveFailures: 0,
          createdAt: now,
        })
        .run()
      created.push(spec.id)
      continue
    }

    // Keep the named agent fresh (a node may have been replaced) without touching operator toggles.
    if (existing.prompt !== spec.prompt || existing.schedule !== spec.schedule || existing.agentId !== target.agentId) {
      db.update(schema.cron)
        .set({ prompt: spec.prompt, schedule: spec.schedule, agentId: target.agentId })
        .where(eq(schema.cron.id, spec.id))
        .run()
      updated.push(spec.id)
    }
  }

  return { created, updated, skipped, renamed }
}
