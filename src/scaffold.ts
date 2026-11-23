/**
 * Fleet R6 — the project skeleton.
 *
 * A new project is more than a config row: it needs the files an agent reads before it acts (context,
 * rules, role runbooks, skill pins, the duty-call rules, a card template). `scaffoldProject` produces
 * that tree as a pure map so it can be reviewed, tested, and written by either the CLI or a script.
 *
 * The skeleton is intentionally small: it states where the truth lives and what the loop is, and
 * leaves domain content to the project.
 */

export interface ScaffoldProject {
  id: string
  name: string
  /** Short one-liner used in CONTEXT.md. */
  summary?: string | undefined
  /** gitea org that hosts the project's repositories. */
  giteaOrg: string
  /** Board id (one board per project). */
  boardId: string
  /** Board web url, when known. */
  boardUrl?: string | null
  /** Template the team was created from. */
  template: string
}

export interface SkeletonFile {
  /** Path relative to the program directory. */
  path: string
  content: string
  /** Skeleton files are created once; an existing file is never overwritten. */
  mode: 'create' | 'create-if-missing'
}

const projectContext = (p: ScaffoldProject): string => `# ${p.name}（${p.id}）

> ${p.summary ?? '一句话说明这个项目要做什么、为谁做。'}

## 事实来源

| 事实 | 位置 |
| --- | --- |
| 工作卡、里程碑、评审结论 | 看板 \`${p.boardId}\`${p.boardUrl ? `（${p.boardUrl}）` : ''} |
| 代码 | gitea \`${p.giteaOrg}\` 组织下的仓库 |
| 项目宪法 | \`RULE.md\`（本目录） |
| 角色手册 | \`.dac/roles/\`（manager / worker / reviewer / ops） |
| 技能版本 | \`.dac/skills.yaml\` 与 \`.dac/skills.lock\` |
| 巡检规则 | \`docs/.dac/DUTY-CALL.md\` |
| 卡模板 | \`.dac/cards.md\` |

## 团队

本项目的团队模板：\`${p.template}\`。角色只做声明，真正的权限由凭据与 skills 决定。

## 记录纪律

- 决定写进 \`docs/decisions/\`（ADR），不要只留在对话里；
- 每次交付在卡上留 \`pass\`/\`fail\` 逐条结论；
- 密钥一律走环境变量，永不入库。
`

const projectRule = (p: ScaffoldProject): string => `# RULE（${p.id}）

## 1. 什么算完成

1. 代码在 gitea 上有 PR，PR 描述逐条对验收；
2. \`tsc\`/测试/构建在本地绿（把命令和数字写进 PR）；
3. 卡上 verdict 为 \`pass\`，评审逐条给出理由；
4. 文档（CONTEXT/RULE/ADR）与代码同步更新。

## 2. 谁能做什么

| 角色 | 可以 | 不可以 |
| --- | --- | --- |
| manager | 读板、派工、建候选卡、写态势 | 改代码、合并 PR |
| worker | 领卡、写代码、开 PR | 自己合并、改别人卡 |
| reviewer | 读 diff、跑只读检查、写 verdict | push、改代码、合并 |
| ops | 部署、体检、修节点 | 改业务代码 |

## 3. 红线

- 不把密钥写进仓库、日志、卡片；
- 不直接推 \`main\`（保护分支）；
- 不绕过评审合并；
- 不擅自改生产配置（人闸）。
`

const roleRunbook = (role: string, p: ScaffoldProject): string => `# ${role}

项目：${p.id}

## 职责

- 读板 \`${p.boardId}\`，认领/推进属于 ${role} 的卡；
- 每轮结束在看板留下可核对的状态（verdict / notes / PR 链接）。

## 边界

- 只做 ${role} 契约内的事（见 manager 的 \`/api/internal/roles\`）；
- 遇到越权/矛盾，停下并上报，不要绕过。
`

const skillsYaml = (): string => `# 本项目引用的技能名（来源与版本在 manager 的 skills: 段；这里只声明用到哪些）
skills:
  - board-api
  - git-flow
`

const cardsTemplate = (): string => `# 卡模板

建卡时逐项填，缺项会被评审打回。

\`\`\`
id: <前缀>-<序号>
title: <一句话可交付>
status: todo
projects: [<项目标签>]
hours: <0.5-6>
assignee_id: <空着等派工>
acceptance:
  - <可验证结果 1>
  - <可验证结果 2>
  - <可验证结果 3（含失败路径）>
verdict:
pr_url:
\`\`\`

## 验收写法

- 写"跑什么命令、看到什么输出"，不写"优化一下"；
- 至少一条负向用例（错误输入/越权/超时）；
- 至少一条可回滚验证。
`

const dutyCall = (p: ScaffoldProject): string => `# Duty-call（${p.id}）

沿用 fleet 的巡检规则 v2（见 fleet-skills 与 manager 仓库 \`docs/.dac/DUTY-CALL.md\`）：

1. **读板** → 算三行（在飞 / 阻塞 / 今日产出+待决策）；
2. **补 WIP**：在飞 < 2 时，从 todo 派工；todo 不够则建候选卡并标 \`needs_po_ok\`；
3. **自动返工**：\`fail\` 的卡直接回原 worker（最多 2 次）；
4. **停滞升级**：2 轮或 4 小时没动 → 建 \`block-<卡>\`；
5. **收口**：\`pass\` 且 PR 非 draft → 合并（策略允许时）；
6. **写态势**：把三行覆盖写到 \`${p.boardId}-status\`。
`

/** The whole skeleton, as a pure map of relative path → content. */
export const scaffoldProject = (p: ScaffoldProject): SkeletonFile[] => [
  { path: 'CONTEXT.md', content: projectContext(p), mode: 'create-if-missing' },
  { path: 'RULE.md', content: projectRule(p), mode: 'create-if-missing' },
  { path: '.dac/roles/manager.md', content: roleRunbook('manager', p), mode: 'create-if-missing' },
  { path: '.dac/roles/worker.md', content: roleRunbook('worker', p), mode: 'create-if-missing' },
  { path: '.dac/roles/reviewer.md', content: roleRunbook('reviewer', p), mode: 'create-if-missing' },
  { path: '.dac/roles/ops.md', content: roleRunbook('ops', p), mode: 'create-if-missing' },
  { path: '.dac/skills.yaml', content: skillsYaml(), mode: 'create-if-missing' },
  { path: '.dac/cards.md', content: cardsTemplate(), mode: 'create-if-missing' },
  { path: 'docs/.dac/DUTY-CALL.md', content: dutyCall(p), mode: 'create-if-missing' },
  { path: 'docs/decisions/0001-record-architecture-decisions.md', content: adr(p), mode: 'create-if-missing' },
]

const adr = (p: ScaffoldProject): string => `# 0001 记录架构决定（${p.id}）

- 状态：接受
- 背景：项目需要一处记录"为什么这样设计"，避免决定只留在对话里。
- 决定：所有影响结构、接口、权限的决定，写成本目录下的编号 ADR。
- 后果：每次改动先看 ADR，冲突时以 ADR 为准并更新。
`
