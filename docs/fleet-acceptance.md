# fleet 里程碑验收（k2-P5-8）

> 适用对象：fleet 子项目的验收人 / 操作员 / PO。目标：证明四条验收标准成立，且**每条都有负例**——
> 一个只会过的检查不是检查（AGENTS.md 验收纪律）。

一句话：把「双项目并行 + fleet 自转 + 桥全程 API」做成**一条可复跑的命令 + 一组真机步骤**，
代码级靠 `src/fleet/acceptance.test.ts`，真机级靠本文 §4。

## 1. 四条验收标准（卡面原文）

1. 项目 A/B 各一队 worker，互不越权、预算独立
2. fleet 自转：cron→派工→验收→回写全程无人
3. 桥 agent 仅凭 API 凭据完成建卡/派工/看状态/受托合并，manager 页面无桥痕迹
4. 全流程零人工改文件（合并/发版人闸除外）

## 2. 代码级验收（一条命令）

```bash
cd <manager 仓>
npx tsx --test src/fleet/acceptance.test.ts
```

期望输出（6 条全绿）：

```
# tests 6
# pass 6
# fail 0
```

这 6 条到四条标准的映射：

| 标准 | 测试 | 负例（该测试里） |
| --- | --- | --- |
| ① | 双团队并排规划：id/端口/钥匙不撞、各自 project_id 绑定；预算按项目独立解析 | 甲队 agent 不会漏进乙队；项目 cap 不向邻居泄漏；无 override 回落全局、fleet 级用全局 |
| ① | 预算在**花销**层面分片：甲超自己 cap 只挡甲 | 乙的 cap 故意设得**低于**甲的花销——若花销被做成共享池，乙会被连坐，此条必红（正是 P5-7 修的坑） |
| ② | cron 触发→派工→回写：cron 行 `lastState=done`、清零失败计数、记一条 `cron_done` 通知 | disabled 的调度**不碰网关**；超预算记 `skipped='budget'` 且不算失败 |
| ③ | 桥消费的原语：reviewer 花名册（fleet 级 vs 项目级区分）+ `pickWorker` 派工 | 全员满载时返回 `ok:false, reason:'all_full'`（桥被告知原因，不是干等） |
| ④ | fleet 真相源（项目/模板/预算）可由配置面完全表达，`planProjectAgents` 产出完整写回 | —（零人工改文件属真机项，见 §4.4） |

## 3. 全量回归

```bash
npm test                    # 期望：全绿（本卡前基线 837 tests，新增 6 条后 843）
npx tsc -p tsconfig.json --noEmit   # 0 错
npx eslint src/fleet/acceptance.test.ts   # 0 error / 0 warning
```

## 4. 真机 E2E（代码级测不到的部分）

代码级证明了「各件能拼起来」，真机级要证明「在部署形态里确实跑通」。以下按四条逐条给命令，
**每条都要抓一条负例**（越权 403 / 预算 409 等）。

### 4.1 ① 双项目并行 + 预算独立

前置：manager 已在跑，且已合成含 P5-3/P5-4/P5-7/P5-9 的 main（见 §5 前置）。

```bash
# 建两个项目（运行时 API，零人工改文件）
curl -sk -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"alpha","name":"Alpha","board_id":"alpha","gitea_org":"dev","program_dir":"/srv/fleet/programs/alpha","runner_daily_budget_usd":2}' \
  http://<manager>/api/projects
curl -sk -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"beta","name":"Beta","board_id":"beta","gitea_org":"dev","program_dir":"/srv/fleet/programs/beta","runner_daily_budget_usd":3}' \
  http://<manager>/api/projects

# 各起一队（three-piece = brain+dev+reviewer）
curl -sk -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"template":"three-piece","runner":"docker"}' http://<manager>/api/projects/alpha/agents
curl -sk -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"template":"three-piece","runner":"docker"}' http://<manager>/api/projects/beta/agents

# 验互不越权：alpha 的 agent 不应出现在 beta 的花名册/派工候选里
curl -sk -H "x-brain-token: $BRAIN_TOKEN" http://<manager>/api/internal/agents   # 逐 agent 看 projectId
```

- 期望：两个项目各 3 个 agent、`projectId` 分别 `alpha`/`beta`、端口/钥匙不撞。
- 负例：拿 alpha 的派工 token 去派 beta 的 agent → 应 403/不匹配；把 alpha 的花销记到 beta 账上 → 预算不连坐。

### 4.2 ② fleet 自转（cron→派工→验收→回写）

```bash
# 建一条 cron（指向某项目的 brain），跑到一个真 turn
curl -sk -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"alpha-brain-1","name":"weekly-review","schedule":"0 8 * * 1","timezone":"Asia/Shanghai","prompt":"<上岗令>"}' \
  http://<manager>/api/internal/crons

# 看结果：run 行（trigger=cron）+ cron 行 lastState + 通知
curl -sk -H "x-brain-token: $BRAIN_TOKEN" http://<manager>/api/internal/crons
```

- 期望：无人干预，cron 到点→派工→（brain 派 dev→reviewer 回写看板）→cron `lastState=done`。
- 负例：把该 cron 的 agent 从配置里删掉 → 记 `skipped='misconfigured'`，不静默；连败 ≥ max → 自动 disable 并留原因。

### 4.3 ③ 桥全程 API（建卡/派工/看状态/受托合并）

按 `docs/bridge-kit.md` 三把钥匙（看板 member key + manager BRAIN_TOKEN + gitea 只写 token）：
建卡走看板 `task.add`，派工走 `POST /api/internal/dispatch`，看状态走看板读接口，受托合并走 Gitea API。

- 期望：桥用三把钥匙独立完成四件事，manager 页面/导航无任何「桥」入口。
- 负例：worker key 调 `task.add` → 403 且看板记 `denied`；manager token 从公网来源派工 → 403；gitea token 推错仓 → 拒。

### 4.4 ④ 零人工改文件

整段 4.1–4.3 跑完后：

```bash
git -C <每个仓> status --porcelain   # 期望空（只有各 agent 自己的工作区/PR 分支有产出）
```

- 期望：项目/agent/预算/cron 全部由 API 写入（DB + 真相源 yaml 由服务端原子写），没有一步要人 vim 文件。
- 人闸只剩两个：**合并**（PO 点）与**发版**（人签名 tag），见 `docs/bridge-kit.md` §6。

## 5. 前置与当前状态（写于 2026-11-09）

真机 E2E 依赖以下 PR 先合 main（本卡开工时均处于 open/testing）：

| PR | 卡 | 依赖项 |
| --- | --- | --- |
| #10 | k2-P5-6 kit CLI | ① 起队/建项目的 CLI 面 |
| #11 | k2-P5-14 在线升级链 | ②（间接，非验收硬前置） |
| #12 | k2-P5-10 桥接入包 | ③ 桥手册 + 凭据集 |
| #13 | k2-P5-9 fleet 验收 agent | ②「验收→回写」这一环 |

**已合 main 的**（真机 E2E 的地基）：P5-1 项目实体、P5-2 团队模板、P5-3 运行时项目 API、P5-4 起队 API、
P5-5 项目页/侧栏、P5-7 分项目预算 + 审批分域、P5-13 受控运维通道。

因此：**代码级验收（§2/§3）现在可全绿；真机级（§4）以「PR 合入后」为完整执行时点**，本卡先交付
可复跑的验收脚本 + 本文 runbook，PR 合入后按 §4 逐条过。
