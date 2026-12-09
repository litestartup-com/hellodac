# k2-P5-13 — 受控运维通道：manager 白名单主机操作 API（kanban-dev-1）

## 理解

给 brain（kanban-brain）开一条受控的"主机操作"通道：`POST /api/internal/host-ops`。
本卡的验收重点不是把命令真跑起来（真跑端是 P5-14，agent 容器里没有 docker），而是**把机制做对**：

- 白名单 op（7 个），非白名单一律拒绝；
- args 只允许受限字段、逐项校验（image tag / DSH version 各有正则，`.strict()` 拒绝多余字段）；
- 命令是**固定 argv 数组**传给 `spawn`，绝不拼 shell 字符串；
- `OPS_EXEC` 开关：默认 `0` = dry-run（校验 + 审计 + 返回将要执行的命令），`1` 才真 spawn；
- 每次调用落一条审计（op / args / caller / 结果 allowed|denied|dry-run / 拒绝原因），包括缺 token、错 token 的 401。

## 做法

- 白名单表 + 校验 + 命令模板 + spawn：`src/services/host-ops.ts`
  - `HOST_OP_NAMES`（7 个 op）、`defineOp`（把每个 op 的 zod schema 类型对齐到 build 函数）、
    `buildHostOp`（白名单 + args 校验一步到位）、`runCommand`（数组 spawn，64KB 截断输出，5 分钟超时）。
  - 命令模板：build-* = `docker build --pull -t <tag> .`；deploy-swap/rollback =
    `docker compose up -d --no-deps manager` + `env { MANAGER_VERSION: tag }`（compose 里用
    `${MANAGER_VERSION}` 插值）；doctor = `docker compose ps`；backup-now = `npm run backup`；
    upgrade-dsh = `npm install -g @deepseek-ai/dsh@<version>`。
- 路由 + token 门：`src/routes/internal.ts` 新增 `POST /api/internal/host-ops`
  - 复用 `tokenOk`/`isPrivateSource`（与 brainGate 同一套语义），但给该路由配了专属
    `hostOpsGate`，因为 brainGate 是模块级 const、不落审计，而本卡要求"缺/错 token 也要落
    denied 审计"。
- 审计：`src/audit.ts` 加 `host_op_allowed` / `host_op_denied` / `host_op_dry_run` 三种 kind；
  `detail` 是 JSON `{ op, args, result, reason }`，`actor` = `brain`。
- 开关说明：`.env.example` 补了 `OPS_EXEC` 注释段。
- 测试：`src/routes/host-ops.test.ts` 覆盖 6 个验收点（合法 dry-run 命令 / 非白名单 403 /
  非法 args 403 / 缺 token 401 / 错 token 401 / 审计字段完整）。

## 踩坑

1. **分支基准**：仓库停在上一张卡 `task/k2-P5-3-runtime-project-api` 的本地分支（未推、未合）。
   必须从 `origin/main` 开 `task/k2-P5-13-ops-channel`，否则会把 P5-3 的 project API 一起带进本卡 PR。
   `git stash -u` → checkout 新分支 → `stash pop` 时 `src/audit.ts` 冲突：resolve 时**只保留
   host_op 三种 kind，把 P5-3 的 `project_created/project_create_denied` 剔掉**（那是另一张卡的活）。
2. **brainGate 不能直接复用对象**：它不落审计，所以缺/错 token 的 denied 审计只能靠专属 gate 里
   复用其 `tokenOk`/`isPrivateSource` 语义来做，而不是套 `gated` 对象。
3. 仓库根目录的 git remote 是 `https://gitea.fleet.local:8443/dev/manager.git`，push 要
   `-c http.sslVerify=false`，令牌在 `~/.dac/credentials/gitea-token`（只读进变量，绝不打印）。

## 结果

- `npm test` 全绿（803 pass / 0 fail / 2 skipped），`npx tsc -p tsconfig.json --noEmit` 通过。
- PR: https://gitea.fleet.local:8443/dev/manager/pulls/4
- 卡已挪 `testing`，`pr_url` 已挂。
