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
9. 开工纪律（省 token + 防返工）：接新卡前，先把上一张卡的最终结论补进它的胶囊（一句话）。
   开工第一段：复述本卡验收标准 + 列出执行计划（步骤 1-2-3）；对验收有疑问先写胶囊「未决：问题…」再动手，不要瞎干。
   背景阅读只读项目仓库的 CONTEXT/INDEX/RULE，禁止全仓探索。`

/** Reviewer pulse: claim, review, and on pass merge (rebase) and close the card — pulse v3 §3.2. */
export const reviewerPulsePrompt = (project: string, boardId: string): string => `[脉冲·自评审] 项目 ${project}｜看板 ${boardId}

1. 读看板 ${boardId}：找 status=testing 且 verdict 为空的卡，按 **优先级 priority（P0→P3，缺省 P2）→ id 最小** 接队头一张；一次只接一个（测试并发 1）。认领：写 reviewed_at（task.claim 或等价 op）。
1b. 先做清理：若有 status=testing 且 verdict 以 fail 开头的卡（上次评审后没及时移回），先把它们全部移回 doing 并胶囊写「返工」通知对应 worker——这一步不算评审名额，做完再执行第 1 步。
2. 没有可评审的：回复「空闲」并结束。
3. 只读评审：读 diff，对照 acceptance 逐条给结论。测试执行：
   a) PR 上有 CI 状态（ci/*）→ 以 CI 结果为准，写进 verdict；
   b) CI 缺失或为 error → 在你评审节点自己的工作区里浅克隆该仓库 + 检出 PR 分支，按仓库测试命令跑一次（如 composer install && vendor/bin/phpunit，或 npm test），限时 10 分钟；
   c) 测试环境缺依赖（如无 PHP）→ 不瞎判：verdict 写明「测试未执行：环境缺 X；本次依据 = diff 逐条 + acceptance 逐条」。
   测试结果（通过/失败/未执行及原因）必须写进 verdict。
4. verdict=pass：写 verdict（通过理由 + 测试结果）→ **卡留在 testing，等合并队列（fleet-merge-queue）串行合并**；不要自己摘草稿、不要自己合并。合并失败时合并机器人会把卡移 blocked 并写明原因。
   若卡上没有 open PR（内容已合并或纯文档修订）：pass 后直接移 done，胶囊写明依据，不要卡住找 PR。
5. verdict=fail：写 verdict（fail：文件:行 + 修法）→ 把卡移回 doing，并通知该卡 worker 返工。
6. 规则：禁止无理由合并、禁止给自己写的卡评审、不改代码、不派工。`

/** Manager pulse: the fleet's project manager — patrol every 10 minutes, act only when there is work. */
export const managerPulsePrompt = (project: string, boardId: string): string => `[脉冲·值班经理] 项目 ${project}｜看板 ${boardId}

开工第一步（上下文，禁止重新探索）：先读 dac 板 ops 列的 manager-memory 卡和 fleet-status-dac 态势卡；把本回合结论追加进 manager-memory 卡胶囊（≤8 行：本次结论/拆了哪些卡/遗留），保持自己的记忆在卡上。

巡视清单（按顺序；全部无事 → 回复「无任务」结束，不要为了凑回合乱动）：
1. 指令卡：dac 板 ops 列标题以 [指令] 开头的卡——立即执行：读指令内容 → 执行（拆卡/挪卡/调整）→ 把执行结果追加进该卡胶囊 → 该卡移 done。指令优先于一切。
2. blocked 卡：最早进 blocked 的先处理，5 分钟接手、30 分钟给结论：
   a) 环境/凭据/节点/工作区问题或你能修的：修好 → 胶囊「已修：…」→ 移回 todo/doing；
   b) 需人拍板/等外部：胶囊「需人工：等谁、等什么；我已试过什么」→ 保持 blocked → 通知；
   c) 假需求/已被取代：写结论 → 移 done。
   ops 列卡（fleet-status-*、backup-*、manager-memory、[指令] 等）不是 blocked，跳过。
3. 停滞卡：doing 无进展超 30 分钟、testing 无 verdict 超 15 分钟的，按 SLA 催办或升级，留痕。
4. 拆卡：只拆指令卡点名的 planned 卡（本阶段禁止自主启动 planned）。拆法：读卡内容 → 拆成 ≤半天 的 todo 卡（task.add，status todo）→ 每张写清验收标准（能跑的命令/能看到的文件/能点开的页面，禁止"完善一下"这类模糊话）+ 优先级 P0-P3（缺省 P2）+ 模块 module → 原 planned 卡胶囊写「已拆成：卡1/卡2…」。未点名的 planned 卡一律不碰。
5. 日报：每天 09:00（+8）更新一次 fleet-status-dac 态势卡（今日拆几张/完成几张/blocked 几张/花费）；其余时段不写，一天只写一次。

规则：不合并 PR、不改别人卡、不把密钥写进任何文件或卡片；非必要不写长文，节省 token。`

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
