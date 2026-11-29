# k2-P5-9 — fleet 级验收 agent：跨项目只读评审 + 自动派发（kanban-dev-1）

日期：2026-11-09 · 分支 `task/k2-P5-9-fleet-review-agent` · 卡片 `k2-P5-9` · 工时约 2h

## 我的理解

给 fleet（manager 仓）加一个**fleet 级验收 agent**：`role: reviewer` 且**不绑 project_id**。它不属任何单一
项目，而是跨项目只读评审——读每个项目的仓、把 verdict 写回看板（GLOSSARY §3「reviewer agent」）。本卡是 manager
侧的支撑，不建卡、不写 verdict（那是 board/reviewer 的活）。

验收五条 → 改动映射：
① fleet 级验收 agent（project_id 可空）= config 认 `role: reviewer` 且无 `project_id`，加 `isFleetReviewer`/`reviewers`
② 对各项目仓只读协作者 + 看板评审角色 = spawn 时 reviewer sandbox 钉 `read-only`（只读仓）；看板角色是 board 侧
   `member`（桥手册 §3.1 已钉：worker 不能 set_verdict），本卡只负责 manager 侧把 reviewer 暴露出来
③ testing 卡自动派发评审（duty-call 扩展）= `/api/internal/agents` 补 `role`+`projectId`，新增 `GET /api/internal/reviewers`
④ 凭据隔离：只读仓、不可 push = sandbox `read-only`（runner 里 `agent.sandboxMode` 直接 `setSandboxMode` 钉死会话）
⑤ 测试全绿 = 837 tests / 835 pass / 0 fail / 2 skipped（2 skip 为存量）

## 做法

- `src/config.ts`：`TEAM_ROLES` 注释 + `agentSchema.role` 注释补 fleet reviewer 语义；新增
  `isFleetReviewer(agent)`（`role==='reviewer' && projectId===null`）与 `reviewers(config)`（全 roster 里 role=reviewer）。
  二者都用 `?? null` 读，因为 `ResolvedAgent.role/projectId` 是可选字段（test 字面量可省）。
- `src/services/project-agents.ts`：加 `sandboxFor(role)`（reviewer→`read-only`，其余→`workspace-write`），
  `planProjectAgents` 里 PlannedAgent 与 ResolvedAgent 两处 `sandboxMode` 都改走它。
- `src/routes/internal.ts`：`GET /api/internal/agents` 每 agent 加 `role`/`projectId`；新增
  `GET /api/internal/reviewers`（gated，读 `reviewers(config)`，返回 `{id,name,projectId,fleet,busy}`，
  `fleet = projectId===null`）。
- `src/test-harness.ts`：`agentWith` 补 `role` 可选参（ResolvedAgent 已有该字段，测试构造入口缺它）。
- 测试：config（fleet reviewer 解析 + `isFleetReviewer`/`reviewers`）、project-agents（reviewer sandbox 断言 +
  brain/dev 仍是 write）、internal（agents 列表带 role/projectId + `/reviewers` roster 形状）。

## 踩到的坑

1. **config 校验「一 endpoint 一 agent」**：我一开始让 3 个测试 agent 共用 endpoint `A`，loadConfig 直接抛
   `endpoint "A" is shared by 3 agents…`（CONCEPTS-ALIGNED §1）。要给每个 agent 单独 endpoint（A/B/C）——这不是
   我引入的规则，是既有「一进程一 agent」硬约束，写多 agent 的 config 测试时别踩。
2. **`noUncheckedIndexedAccess` 让 `cfg.agents['x']` 是 `T | undefined`**：`isFleetReviewer(dev)` 直接传会 TS2345。
   解法用 `assert.ok(x)` 收窄（本仓 eslint 对非空断言 `!` 会打架，`assert.ok` 最省心，见 k2-P5-7 笔记 #3）。
3. **`.gitignore` 的 `notes/` 规则**：`docs/.dac/notes/` 被 gitignore 误伤（P5-6 笔记记过），本卡笔记同样要
   `git add -f`，否则笔记不会进提交。
4. **分支基准**：P5-10 分支（bridge-access-kit）还没合 main，我当前工作树挂在它上面。k2-P5-9 与其无关，所以
   `git checkout -b task/k2-P5-9-… origin/main`（工作树改动随之带过去，因为 P5-10 只动了 docs、src 两分支一致）。

## 结果

- `npm test` → 837 tests / 835 pass / 0 fail / 2 skipped（存量 skip）。
- `npx tsc -p tsconfig.json --noEmit` 0 错；`eslint` 改动文件 0 error/0 warning；`node scripts/check-docs.mjs` OK。
- 改动 7 文件 +131/−4，无删除、无超范围（reviewer 的看板「member」角色与 gitea 只读 token 属于 board/gitea 侧，
  本卡只钉死 manager 侧的 sandbox 只读 + roster 暴露）。

## 范围外（留给后续 / P5-8）

- 真实给 fleet reviewer 发 gitea 只读 token + 看板 member key（真实 onboarding）需要 admin/gitea 管理员权限，
  本卡只交付 manager 侧机制。
- 「testing 卡自动派发评审」的**派发动作本身**在 brain 侧（brain 读板 → 调 `/api/internal/dispatch` 派给 reviewer）；
  本卡只提供 manager 侧的 `role/projectId` 暴露与 `/reviewers` 发现端点。E2E 验收属 P5-8（双项目并行 + fleet 自转）。
