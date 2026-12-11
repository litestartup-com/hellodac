# dsh022-main-corridor-1 — DSH 0.2.2 走廊①：矩阵行 + profile-lock + 镜像默认版本（kanban-dev-1）

日期：2026-12-11 · 分支 `task/dsh022-main-corridor-1-matrix-locks-node24` · 卡片 `dsh022-main-corridor-1` · module=dsh-api

## 理解

在 `dev/dac-manager` 仓补齐 0.2.1 / 0.2.2 走廊代码改动，并把默认版本切到 0.2.2-rc.5（Node 24）。只改仓、不部署不重启。

四条验收都是 grep 自证：

1. `src/dsh-matrix.ts`：`0.2.2-rc.5` / `0.2.1-rc.5` 两行，gateway=`github:litestartup-com/dsh-api-gateway#f73cc2d`、status=verified；默认行=0.2.2-rc.5。
2. `images/node/gen-node-profile.mjs`：两版→f73cc2d 的映射。
3. `src/host-node/profile-locks.ts`：0.2.1 / 0.2.2 两版内嵌锁注册。
4. `images/node/Dockerfile`：node:24-bookworm-slim 与 0.2.2-rc.5。

## 做法

- `src/dsh-matrix.ts`：加 `GATEWAY_REF_020_1` / `GATEWAY_REF_020_2`（都=f73cc2d），SUPPORTED_DSH 头部插两行（0.2.2-rc.5 首行=默认、0.2.1-rc.5 次行），0.2.0 退到第三行。
- `images/node/gen-node-profile.mjs`：`DSH_VERSION` 默认 0.2.2-rc.5；`GATEWAY_REF_BY_VERSION` 补两版→f73cc2d；`LEGACY_PEER_PINS` 补 0.2.1 三件 facade peer（sandbox-policy/session/settings，让严格解析收敛到 0.2.1 而非 facade 的 `^0.2.2-0` 臂）。
- `src/host-node/profile.ts`：同样补 0.2.1 的 `LEGACY_PEER_PINS`（与 gen-node-profile 逐字同步，check-docs 断言）。
- `src/host-node/profile-locks.ts`：0.2.1-rc.5 / 0.2.2-rc.5 内嵌锁注册（`dsh-profile-dac-node` 根名，与容器锁内容一致，只改根名）。
- `images/node/Dockerfile`：`NODE_IMAGE=node:24-bookworm-slim` + `DSH_VERSION=0.2.2-rc.5`（含 China 镜像注释同步）。
- `src/cli/setup.ts`：默认 facade ref 从硬编码 `GATEWAY_REF`（0.2.0 走廊 ref）改为 `resolvePair(COMPAT_DSH_VERSION)?.gateway ?? GATEWAY_REF`——否则默认切 0.2.2 后，裸机安装仍会配 0.2.0 的 facade，门面 pin 与矩阵默认行脱节。
- pin 三角形同步（check-docs 断言默认行=矩阵首行，四处必须一致）：`scripts/make-release.mjs`、`docker-compose.yml`、`scripts/gen-env.sh`、`install.ps1`、`manager.config.container.example.yaml` 全部 0.2.0-rc.2 → 0.2.2-rc.5。
- `scripts/upgrade-node-version.mjs`：SUPPORTED 表补 0.2.2 / 0.2.1 行（legacyPeerDeps=false）+ `GATEWAY_REF_BY_VERSION` 补两版映射（check-docs 断言矩阵行必须出现在 SUPPORTED）。
- 测试同步：`src/dsh-matrix.test.ts`（默认+矩阵形状+resolvePair/gateway）、`src/config.test.ts`（示例镜像 tag）、`src/cli/setup.test.ts` / `src/host-node/profile.test.ts`（默认不再带 `--legacy-peer-deps`）、`src/routes/nodes.test.ts`（wizard 下拉矩阵 5 行 + 状态 5×verified）。

## 踩坑

1. **默认翻转的爆炸半径很大**：`COMPAT_DSH_VERSION = SUPPORTED_DSH[0]`，check-docs 把「矩阵首行」当作默认真值，联动校验 Dockerfile ARG、make-release 默认 tag、compose 默认 tag、gen-env、install.ps1、manager 示例、gen-node-profile 默认、upgrade-node-version 的 GATEWAY_REF——漏一处 check-docs 就红。所以「加两行」实际是「翻转默认 + 同步一堆派生面」。
2. **`origin/main` 已带部分走廊残留**：容器锁文件（`images/node/profile-lock/0.2.{1,2}-rc.5.package-lock.json`）和 `profile-locks.ts` 的 0.2.1/0.2.2 内嵌锁在 origin/main 上已有（feat/event-driven-v3 合入时带进来的），缺的是矩阵行 + gen-node-profile 映射 + Dockerfile 默认 + `profile.ts` 的 0.2.1 peer pins。别重复生成锁，也别漏掉 `profile.ts`（否则 `profile-lock.test.ts` 按矩阵行比对容器锁根依赖会红）。
3. **PR 草稿靠 `WIP:` 前缀**：Gitea API 不收 `draft` 字段（PATCH `{"draft":true}` 无效、draft=False），标题加 `WIP:` 前缀后 draft=True、mergeable=False。这是本 fleet Gitea 的既有约定（沿用 k2-P5-* 笔记）。
4. **分支被并发切来切去**：仓库里同时存在 `matrix-locks-node24` 与 `matrix-lock-image` 两个空分支（历史自动拉闸/重派留下的），会话期间 HEAD 被切过几次；uncommitted 改动随工作树走、不随分支丢。最终落在 `matrix-locks-node24` 提交。
5. **`npm test` 全量跑会「Promise resolution is still pending」**（Node 24 + tsx --test 的全局问题），但按文件逐个 `tsx --test <file>` 是干净的；用后者验收，别被全量跑的红吓到。

## 结果

- grep 四条件全部命中（见上「理解」）。`node scripts/check-docs.mjs` OK；`npm run typecheck` 通过。
- 按文件测试全绿：dsh-matrix 6/6、profile-lock 2/2、profile 12/12、config 63/63、setup 16/16（1 skip）、nodes 14/14。
- 提交 `8e51fc5`，PR #8（`WIP:` 草稿）：https://gitea.ohdsh.com/dev/dac-manager/pulls/8
- 卡已 `link_ext` 挂 PR、挪 `testing`。

## 范围外（留给后续卡）

- 不部署不重启（本卡要求）；镜像真构建属 `dsh022-image-build`，conformance 重钉属 `dsh022-conformance-ci`。
- `0.2.1/0.2.2` 行的 verified 证据（conformance 17/17、question/approval resume 等）来自既有走廊卡，本卡只落矩阵行与 pin，未复跑 full-chain smoke。
