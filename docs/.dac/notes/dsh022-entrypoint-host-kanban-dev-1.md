# dsh022-entrypoint-host — 修复 node entrypoint 的 --host 绑定回归（kanban-dev-1）

日期：2026-12-13 · 分支 `task/dsh022-entrypoint-host-bind-ipv4` · 卡片 `dsh022-entrypoint-host` · module=node-image

## 理解

r2 镜像 canary 失败：main 的 `images/node/entrypoint.sh` 在 profile-local bin 分支直接
`exec node "$PROFILE_BIN" --profile dac-node --no-open "$@"`，没有为 0.2.x 计算具体 IPv4 并传
`--host`；manager 的 docker runner 只传 `--port` / `--trusted-host`（`src/nodes/docker-runner.ts`），
不传 `--host`。DSH 0.2.x 的 dsh-host-webserver 显式拒绝通配绑定（`host=0.0.0.0` →
"binding every interface would expose remote code execution"），于是新镜像启动失败。r2 临时在本地
补了 NODE_IP + `--host` 逻辑（label note=entrypoint-host-fix），仓库仍未修；本卡把该逻辑合回 main。

**回归溯源**：这其实是一次**被运维基线恢复误伤的回归**。align-01（`1877ea7`，2026-11-21）已经修过同样问题，
改了两个文件：① `images/node/gen-node-profile.mjs` 的 webserver 行 `host: '0.0.0.0'` → `host: !!js ctx.webStartup.host ?? '0.0.0.0'`；
② `images/node/entrypoint.sh` 的 profile-local bin 分支取容器 IPv4 传 `--host`。随后 `c9de1db`
（dacfleet-ops "baseline p43 source recovered from production trees"）用生产树旧快照把这两处又覆盖回了旧态，
main 就此回归。所以本卡必须**两个文件一起回补**，只改 entrypoint 而漏掉 gen-node-profile 的话，`--host` 会被
patch 里硬编码的 0.0.0.0 覆盖、等于没修。

## 做法

- `images/node/entrypoint.sh` 的 profile-local bin 分支：
  `NODE_IP="$(hostname -I 2>/dev/null | awk '{...取首个 IPv4...}')"`，追加 `--host "$NODE_IP"`；
  无地址时 `echo ... refusing to bind 0.0.0.0 >&2; exit 1`。legacy（无 profile bin）路径 `exec dsh ... "$@"` 不动。
- `images/node/gen-node-profile.mjs`：webserver 行 `host: '0.0.0.0'` → `host: !!js ctx.webStartup.host ?? '0.0.0.0'`，
  并把内联注释恢复为「host/port 都经 CLI 动态表达式透传」的说明（align-01 原样）。
- `scripts/check-docs.mjs` 加 5 条 grep 断言：entrypoint 计算 NODE_IP / 追加 --host / 无地址显式失败 / legacy 路径不变，
  以及 gen-node-profile 的 webserver 行必须透传 `ctx.webStartup.host`。

## 自证

- `bash -n images/node/entrypoint.sh` → OK（语法）。
- `node scripts/check-docs.mjs` → OK（含新增 5 条断言）。
- `npx eslint scripts/check-docs.mjs` → OK。
- NODE_IP 提取逻辑单独验证：空输入 / IPv6-only → 空（触发显式失败）；`2001::1 10.1.2.3 192.168.0.9` → `10.1.2.3`。
- `grep -n "host: !!js ctx.webStartup.host" images/node/gen-node-profile.mjs` → 命中（webserver 行透传 --host）。

## 踩坑

1. `hostname -I` 可能把 IPv6 排在前面，直接用 `awk '{print $1}'` 会取到 IPv6；要按 IPv4 正则过滤取首个。
2. 本地 `main`（8bec114）落后于 `origin/main`（a975b5f），必须从 `origin/main` 开分支，别从本地 main。
3. Gitea 1.22 建 PR 无 `draft` 字段，草稿靠标题 `WIP:` 前缀（沿用既有约定）；push 用
   `https://kanban-dev-1:<token>@gitea.ohdsh.com/...` + `-c credential.helper=`（避免 credential storage lock 报错）。

## 结果

- 提交 `53093f5`（entrypoint + check-docs 4 条）、`7019bea`（gen-node-profile 透传 ctx.webStartup.host + check-docs 第 5 条断言）。
- PR #13（`WIP:` 草稿）：https://gitea.ohdsh.com/dev/dac-manager/pulls/13
- 卡已 `task.move` → `testing` + `task.link_ext` 挂 PR。

## 范围外

- 不构建/不部署镜像（本卡要求）；镜像真构建属发布侧。
