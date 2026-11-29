# k2-P5-14 — 在线升级链：staging 冒烟 + 一键切换 + 自动回滚（kanban-dev-1）

## 理解

把「发布」从手工变成一条可审计、失败即回滚的链。验收四条：

1. 合并 main → 运维通道构建镜像 → staging 实例（rag1 第二套栈）冒烟（doctor/smoke 绿）→ 切换生产 tag → 失败自动回滚旧 tag；
2. 节点/DSH 层随发布链重建（kit 已有 `images/node` 构建件）；
3. 全程在线、本地机器无关；
4. 验收 = 一条「改代码 → 合并 → 构建 → 冒烟 → 切换」全在线上，回滚演练成功一次。

本卡落在 manager 仓（fleet 子项目），P5-13 的 host-ops 白名单是它的机制地基：链里能复用白名单 op 的步骤
（build-manager / deploy-swap / rollback / upgrade-dsh）直接复用，staging 专属两步（staging-up / staging-smoke）
用同一套「固定 argv、绝不拼 shell」的纪律在链内构造。

## 做法

- 编排器：`src/services/upgrade-chain.ts`
  - `buildUpgradePlan` / `runUpgradeChain`；输入 `{ image, stagingPort?, rollbackTag?, dshVersion? }`。
  - 步骤：`build`（复用 build-manager）→ `staging-up`（compose project `fleet-staging`、独立端口/数据卷）→
    `staging-smoke`（`curl http://127.0.0.1:<port>/healthz`）→ `deploy-swap`（切生产 tag）→ `upgrade-dsh`（预留，
    传 `dshVersion` 才跑，否则 skipped）。
  - 失败即回滚：开头读一次旧 tag（`--rollback-tag` 优先，否则 `.env` 的 `MANAGER_VERSION`）；任一步失败立即
    `rollback` 回旧 tag 并返回 `rolledBack: true`；旧 tag 未知则 `rolledBack: false` 并写清原因。
  - dry-run：`OPS_EXEC` 非 `1` 时只返回计划（每步带将要/将要执行的 argv），一个命令都不 spawn。
  - 审计字段：`upgradeChainAuditDetail` 输出 `{ newTag, oldTag, dryRun, rolledBack, ok, reason, stagingPort, steps[{name,status,exitCode,detail}] }`。
- 路由：`src/routes/internal.ts` 新增 `POST /api/internal/upgrade`，token 门 = `gated`（brainGate：私网源 +
  `X-Brain-Token` 常数时间比较），body `{ image, stagingPort?, rollbackTag?, dshVersion? }`；每次调用落一条
  `upgrade_chain` 审计（`src/audit.ts` 加 kind）。
- 脚本：`scripts/upgrade-chain.sh`（bash，可被人工/CI 直接调用，步骤与回滚语义和路由一致），参数
  `--image / --dry-run / --rollback-tag / --dsh-version / --staging-port`。
- staging 模板：`docker-compose.staging.yml`（`name: fleet-staging`，`127.0.0.1:<STAGING_PORT>:8080`，独立
  `staging-data` 卷）——是模板，rag1 上的 env/卷/网络由 PO 落地时适配。
- 测试：`src/services/upgrade-chain.test.ts` 覆盖 ① 成功路径逐绿切生产 ② staging 冒烟失败自动回滚且不切生产
  ③ 切换失败回滚 ④ dry-run 不执行任何命令 ⑤ 审计字段完整（外加：非法 tag 前置拒绝、upgrade-dsh 预留/传版本才跑）。

## 镜像版本矩阵（DSH 层随链重建的锚点）

| 层 | 镜像 / 包 | 版本来源 |
| --- | --- | --- |
| manager 生产 | `hellodac/dac-manager:${MANAGER_VERSION}` | `.env` `MANAGER_VERSION`（compose 默认 `1.2.0`） |
| manager staging | 同上，独立 compose project `fleet-staging` | 链内 `MANAGER_VERSION=<image>` + `STAGING_PORT` |
| 节点/DSH 镜像 | `${DSH_NODE_IMAGE:-hellodac/dac-node:0.2.0-rc.2}` | compose `images/node`（kit 构建件） |
| DSH npm 包 | `@deepseek-ai/dsh`（`COMPAT_DSH_PACKAGE`） | `upgrade-dsh` op：`npm install -g @deepseek-ai/dsh@<version>` |
| DSH 默认版本 | `0.2.0-rc.2`（`COMPAT_DSH_VERSION`） | `src/dsh-matrix.ts` 首行 |
| DSH↔facade 矩阵 | `0.2.0-rc.2` / `0.1.5-rc.2` / `0.1.2-rc.1`（`SUPPORTED_DSH`） | `src/dsh-matrix.ts`，每行一个 `(dsh, gateway)` 对 |

`upgrade-dsh` 在链中是预留步骤：不传 `dshVersion` 时 skipped；传了则按上面矩阵的包名+版本重建节点/DSH 层。

## 本地无法执行的部分（真实 rag1 staging）

本环境（agent 容器）没有 docker / 没有真实 rag1 主机 / 没有第二套 staging 栈，所以以下只能在 rag1 由 PO 演练：

1. **真实构建镜像**：`docker build --pull -t <tag> .` 需要 rag1 上的 dockerd 与镜像源；
2. **真实 staging 栈**：`docker compose -p fleet-staging -f docker-compose.staging.yml up -d` 需要 rag1 上的
   `docker-compose.staging.yml`（本仓给的是模板）与独立数据卷；
3. **真实冒烟**：`curl http://127.0.0.1:<port>/healthz` 需要 staging manager 真的起来、且端口可回环访问；
4. **真实回滚演练**：切生产 tag + 回滚都发生在 rag1 的生产 compose 上。

代码侧（编排器、路由、脚本、单测、审计）已在本仓完成并全绿；上述四条是「真实演练」部分，留给 PO 在 rag1 执行。

## 人工演练步骤（3 条命令，PO 在 rag1 执行）

```bash
# 1) 先看计划（dry-run，不执行任何命令）
bash scripts/upgrade-chain.sh --image 1.3.0 --dry-run

# 2) 真升级：构建 → staging 冒烟 → 切生产
OPS_EXEC=1 bash scripts/upgrade-chain.sh --image 1.3.0

# 3) 回滚演练：给一个会在冒烟/切换处失败的镜像，看它自动回滚回 1.2.0
OPS_EXEC=1 bash scripts/upgrade-chain.sh --image 1.3.0-broken --rollback-tag 1.2.0
```

等价路由（brain 侧，token 门同 brainGate）：

```bash
curl -k -X POST https://<manager>/api/internal/upgrade \
  -H "X-Brain-Token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"image":"1.3.0"}'
```

## 结果

- `npx tsx --test src/services/upgrade-chain.test.ts`：7 pass / 0 fail；`src/routes/upgrade.test.ts`：3 pass / 0 fail。
- `npx tsc -p tsconfig.json --noEmit` 通过；`npm test` 全绿（838 tests / 836 pass / 0 fail / 2 skipped）。
- PR：https://gitea.fleet.local:8443/dev/manager/pulls/11
- 卡已挪 `testing`，`pr_url` 已挂。

## 范围外（留给后续卡 / PO）

- rag1 真实 staging 栈与回滚演练（本卡只做到代码 + 单测，见上「本地无法执行的部分」）。
- `docker-compose.staging.yml` 只是模板，rag1 落地时的 env/卷/网络/`DOCKER_GID` 由 PO 适配。
