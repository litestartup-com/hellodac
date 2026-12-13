# dsh022-entrypoint-host — 修复 node entrypoint 的 --host 绑定回归（kanban-dev-1）

日期：2026-12-13 · 分支 `task/dsh022-entrypoint-host-bind-ipv4` · 卡片 `dsh022-entrypoint-host` · module=node-image

## 理解

r2 镜像 canary 失败：main 的 `images/node/entrypoint.sh` 在 profile-local bin 分支直接
`exec node "$PROFILE_BIN" --profile dac-node --no-open "$@"`，没有为 0.2.x 计算具体 IPv4 并传
`--host`。manager 的 docker runner 只传 `--port` / `--trusted-host`（`src/nodes/docker-runner.ts`），
不传 `--host`；DSH 0.2.x 显式拒绝 `--host 0.0.0.0`（安全原因，`dsh-web-app/lib/startup.js`），
于是新镜像绑定 0.0.0.0 被拒。r2 临时在本地 entrypoint 补了 NODE_IP 逻辑（label note=entrypoint-host-fix），
仓库仍未修；本卡把该逻辑合回 main。

## 做法

- `images/node/entrypoint.sh` 的 profile-local bin 分支：
  `NODE_IP="$(hostname -I 2>/dev/null | awk '{...取首个 IPv4...}')"`，追加 `--host "$NODE_IP"`；
  无地址时 `echo ... refusing to bind 0.0.0.0 >&2; exit 1`。legacy（无 profile bin）路径 `exec dsh ... "$@"` 不动。
- `scripts/check-docs.mjs` 加 4 条 grep 断言：计算 NODE_IP / 追加 --host / 无地址显式失败 / legacy 路径不变。

## 自证

- `bash -n images/node/entrypoint.sh` → OK（语法）。
- `node scripts/check-docs.mjs` → OK（含新增 4 条断言）。
- `npx eslint scripts/check-docs.mjs` → OK。
- NODE_IP 提取逻辑单独验证：空输入 / IPv6-only → 空（触发显式失败）；`2001::1 10.1.2.3 192.168.0.9` → `10.1.2.3`。

## 踩坑

1. `hostname -I` 可能把 IPv6 排在前面，直接用 `awk '{print $1}'` 会取到 IPv6；要按 IPv4 正则过滤取首个。
2. 本地 `main`（8bec114）落后于 `origin/main`（a975b5f），必须从 `origin/main` 开分支，别从本地 main。
3. Gitea 1.22 建 PR 无 `draft` 字段，草稿靠标题 `WIP:` 前缀（沿用既有约定）；push 用
   `https://kanban-dev-1:<token>@gitea.ohdsh.com/...` + `-c credential.helper=`（避免 credential storage lock 报错）。

## 结果

- 提交 `53093f5`，PR #13（`WIP:` 草稿）：https://gitea.ohdsh.com/dev/dac-manager/pulls/13
- 卡已 `task.move` → `testing` + `task.link_ext` 挂 PR。

## 范围外

- 不构建/不部署镜像（本卡要求）；镜像真构建属发布侧。
