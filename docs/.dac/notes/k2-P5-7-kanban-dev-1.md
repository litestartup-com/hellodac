# k2-P5-7 — 分项目预算 + 审批分域（kanban-dev-1）

## 理解

本卡做两件事，都在 manager 仓（fleet 子项目）：

1. **预算下沉到项目**：brain / runner 的日预算从全局下沉到 `projects.<id>`，全局值只作
   **默认兜底**（不是共享池）。语义是「每个项目的预算 = 该项目自己的上限，量该项目自己的花销」——
   所以 spend 必须按项目分片，否则两个项目会共用一个全局额度、各自预算形同虚设。
2. **审批队列按项目分域**：`approval_queue` 每行带上 `project_id`（记录时从 agent 的
   `project_id` 抄来），两个列表口子支持 `?project=` 过滤，让项目 reviewer 只看自己的待审。

验收四条：① 预算按项目 ② 审批分域 ③ 全局默认兜底 ④ 测试全绿。

## 做法

- `src/config.ts`：`projectSchema` 加 `brain_daily_budget_usd` / `runner_daily_budget_usd`
  （optional + positive）；`ResolvedProject` 加两个 micro-USD 字段；loadConfig 里换算；
  导出 `brainBudgetForProject` / `runnerBudgetForProject`（project 值 ?? 全局值 ?? null）。
- `src/routes/internal.ts`：`brainSpendToday(projectId)` 加 `JOIN agent` 按 `agent.project_id`
  分片（null = fleet 级）；三处（`/api/internal/agents` 预报、chats/prompt、dispatch）改走
  `brainBudgetForProject` + 分片 spend。预报从单个 `brainBudget` 变成按项目的 map（`'*'` = fleet 级）。
- `src/cron/schedule.ts` + `src/usage/store.ts`：`daySpend(db, day, projectId?)` 加可选项目分片
  （undefined = 全量、null = fleet 级、string = 该项目，join `run -> agent`）；
  `budgetBlock(projectId)` 用 `runnerBudgetForProject` + 分片 `daySpend`。
- 审批分域：`schema.ts` 加 `projectId` 列 + DB migration 27（`ALTER TABLE approval_queue
  ADD COLUMN project_id`）；`runner.ts` 记录时写 `agent.projectId ?? null`；web/internal 两个
  `GET /api/approvals` 加 `?project=` 过滤。
- 运行时写入面：`POST /api/projects` body 收两个预算字段，`config-projects.ts` 的
  `projectEntryOf`/`projectsOnDisk` 往返带预算（否则编辑项目会把这些字段抹掉）。
- config version 3 → 4（纯 stamp，可选字段无需数据迁移）。

## 踩坑

1. **版本 bump 会反噬示例文件**：`src/config.test.ts` 有一条「容器示例必须过 schema」的测试，
   它 `loadConfig(manager.config.container.example.yaml)`。我把 CURRENT 从 3 提到 4 后，这个
   版本 3 的示例被 loadConfig 触发迁移**就地重写**（剥注释、版本盖章），导致 git 工作区冒出
   一份「不是我改的」diff。修法：先把示例恢复，再把两个示例文件的 `config_version` 都改成 4。
   —— 教训：**改 CURRENT_CONFIG_VERSION 时，仓库里所有 `config_version: N` 的示例/测试 fixture
   都要一起翻**，否则任何 load 这些文件的测试都会触发写回、剥注释。
2. **spend 分片语义别做成「共享池」**：`projectBudget ?? global` 只决定「上限值取哪个」，
   spend 永远按目标项目的 agent 分片量。若把全局预算当共享额度、spend 却按项目分，会出现
   项目 A 超了全局预算、项目 B 却被连坐的错。
3. **`noUncheckedIndexedAccess` + eslint 打架**：`config.projects!['pa']!` 这类双感叹号，
   tsc 需要第二个 `!`、eslint 又说它多余。用局部变量 + `if (x)` 收窄最省心。
4. push 到 gitea 要 `-c http.sslVerify=false`，token 只读进变量（`~/.dac/credentials/gitea-token`），
   绝不上命令行/argv。

## 结果

- `npm test` 全绿：825 tests / 823 pass / 0 fail / 2 skipped（2 skip 为存量）。
- `npx tsc -p tsconfig.json --noEmit`、`eslint`、`node scripts/check-docs.mjs` 全过。
- 新增 4 条测试：config 预算解析+兜底、internal 按项目 brain 预算、cron 按项目 runner 预算、
  approval `?project=` 过滤。
- PR #9（草稿，`WIP:` 前缀）: https://gitea.fleet.local:8443/dev/manager/pulls/9
- 卡已挪 `testing`，`pr_url` 已挂。

## 范围外（留给后续卡）

- 消费 `?project=` 的项目级 reviewer 路由是 P5-8 / P5-9，不在本卡。
- 「某项目显式无上限」覆盖全局 cap 的能力未做（absent = 兜底全局）。
