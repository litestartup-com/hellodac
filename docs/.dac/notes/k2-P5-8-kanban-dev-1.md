# k2-P5-8 — fleet 里程碑 E2E 验收（kanban-dev-1）

日期：2026-11-09 · 分支 `task/k2-P5-8-fleet-acceptance` · 卡片 `k2-P5-8` · 工时约 2.5h

## 我的理解

这张卡不是再写一个功能，而是**给 fleet 里程碑收口**：把四条验收标准做成「一条命令能跑 + 一份真机
runbook 能照做」的验收，并且**每条都带负例**（AGENTS.md 验收纪律：只会过的检查不是检查）。fleet 的
各件（项目实体 P5-1、团队模板 P5-2、起队 API P5-4、预算 P5-7、验收 agent P5-9、桥接入包 P5-10）已经
各有单测，缺的是**拼起来**的证据：两个项目真的互不越权、预算真的按项目分片、cron 真的无人值守闭环、
桥真的只凭 API 干活。

## 做法

1. **`src/fleet/acceptance.test.ts`（6 条）**：一个文件映射四条标准，测的是件与件之间的缝，不是重测单件——
   - ① 双团队并排规划（id/端口/钥匙不撞、各自 project_id 绑定）+ 预算按项目独立解析；
   - ① 预算在**花销**层面分片：甲超自己 cap 只挡甲，乙的 cap 故意设得**低于甲的花销**——若有人把花销
     做成共享池，乙会被连坐、这条必红（正是 P5-7 笔记 #2 的坑，专门留负例盯住）；
   - ② cron 触发→派工→回写（`lastState=done`、清零失败计数、`cron_done` 通知）+ 负例（disabled 不碰网关、
     超预算 `skipped='budget'` 不算失败）；
   - ③ 桥消费的原语（reviewer 花名册 fleet/项目级区分 + `pickWorker`）+ 负例（全员满载 `all_full`）；
   - ④ 真相源可由配置面完全表达，`planProjectAgents` 产出完整写回。
2. **`docs/fleet-acceptance.md`**：真机 runbook（四条逐条命令 + 负例 + 前置 PR 清单），供 PR 合入后照做。

## 踩坑

1. **假 `runTurn` 不写 run 行**：scheduler 的成功路径里，run 行是**真 `runAgent`** 写的，scheduler 自己只写
   cron 行 + 通知。我一开始断言 `runsFor(db,'c1').length===1`，恒 0。改成断言 `cron_done` 通知（那才是
   「cron 结果无调用方」时 scheduler 自己留的证据）。
2. **`exactOptionalPropertyTypes` 让 `projects: over.projects` 报错**：`AppConfig.projects?` 是可选，直接塞
   `undefined` 会 TS2375。用条件展开 `...(over.projects !== undefined ? { projects: over.projects } : {})`。
3. **`noUncheckedIndexedAccess` + `no-unnecessary-type-assertion` 打架**：`cfg.projects?.['alpha'] as ResolvedProject`
   既被 tsc 要求收窄、又被 eslint 说断言多余。用局部变量 + `assert.ok(x)` 收窄最省心（k2-P5-9 笔记 #3 同款）。
4. **负例要能真红**：预算分片那条，最初乙的 cap 设 10$、甲花 5$，即使共享池 bug 复发乙也不会被挡（假阴性）。
   把乙 cap 压到 3$（< 甲的 5$）后，共享池 bug 一复现乙就跟着 `budget` 被挡，测试才会红。

## 结果

- 验收脚本：`npx tsx --test src/fleet/acceptance.test.ts` → 6 tests / 6 pass / 0 fail。
- 全量 `npm test` → **843 tests / 841 pass / 0 fail / 2 skipped**（2 skip 为存量，基线 837 + 本卡新增 6）。
  `npx tsc -p tsconfig.json --noEmit` 0 错；`npx eslint src/fleet/acceptance.test.ts` 0 error / 0 warning。
- 真机 E2E 依赖 4 个 open PR（#10/#11/#12/#13）先合 main，本卡不假装已真机闭环——见 `docs/fleet-acceptance.md` §5。

## 范围外 / 前置

- **真机 E2E 未跑**：P5-6/P5-9/P5-10/P5-14 四个 PR 尚在 testing，且我需要 `BRAIN_TOKEN` 才能驱动 manager 内部面
  （dev 节点没有该 token，属 brain/桥侧）。已把真机步骤写成 runbook，等 PR 合入后照 §4 逐条过。
- 桥的「建卡/受托合并」属 board + gitea 侧（bridge-kit.md 已定义），本卡只在 manager 侧验证桥消费的原语。
