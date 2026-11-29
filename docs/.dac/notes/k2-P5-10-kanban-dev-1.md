# k2-P5-10 — 桥接入包：API 凭据集 + 桥上岗令 runbook（kanban-dev-1）

## 理解

桥 = 只凭 API 凭据与车队交互的外部集成方（**不在** `agents[]`、**不占**模板名额、**页面无入口**）。
本卡产出「桥接入包」= 三种凭据 + 一份手册。四条验收全是文档向：① 凭据集 + 五动词手册 ② 独立部署
③ 人只留合并/发版两闸 ④ 负例凭据缺失报错清晰。

## 做法

- 新增 `docs/bridge-kit.md`（manager 仓），结构：桥是什么 / 凭据集 / 凭据获取 / 桥上岗令五动词 / 部署 /
  边界 / 负例 / 实测记录。
- **关键判断：桥的看板角色必须是 `member`（不是 `worker`）**。建卡 `task.add` 与 `task.set_verdict` 都属
  `add_edit` 权限，`worker` 只能 claim/release 与 own-only 的 move/edit/link_ext（`server.py _allowed/_op_perm`）。
  写进 §3.1 与 §4.1。
- 三种凭据各管一个面、互不通用（凭据隔离）：看板 key（`x-api-key`）、manager 派工 token（`x-brain-token`，
  即 `.env` 的 `BRAIN_TOKEN`）、gitea token（受托合并）。
- 负例逐条实测（看板侧）或代码核对（manager/gitea 侧），并在 §8 如实标注哪些 live、哪些 code-derived。

## 踩坑

1. **分支基准**：P5-6（kit CLI，`src/cli/project.ts`）还没合并，`origin/main` 上根本没有这个文件。本卡是纯
   文档交付，正好不依赖它；但评审在 P5-6 观察到的「createIdentity 丢弃一次性 key」缺口本卡改不了（在未合并
   分支里），只能标为遗留（见下）。
2. **看板写接口每写一条先读 seq**：`task.move` 和 `task.link_ext` 是两条 op，各自带最新 `base_seq`；先 move
   （seq 313→314）再 link_ext（314→315）都 200。
3. **worker 越权会被拒、且不静默**：实测 worker 调 `POST /api/identities` → `403 only an admin may create
   identities`；`task.add` 同理（代码核对：`_allowed(worker, "task.add")` 为 False → 拒 + 写 denied 审计）。这是
   §7 负例表的依据。
4. **PR 草稿靠 `WIP:` 前缀**：Gitea 1.22 API 不收 `draft` 字段，标题 `WIP:` 前缀让 `draft=true`、
   `mergeable=false`（PR #12 实测）。
5. **`.gitignore:34 notes/` 会误伤 `docs/.dac/notes/`**（k2-P5-6 笔记记过的坑）：本卡笔记用 `git add -f`。

## 结果

- `docs/bridge-kit.md` 一个文件、无删除、无超范围。
- 看板侧读接口与负例 live 实测；manager 内部 dispatch 与 gitea merge 为代码核对（我无 admin / 脑 token /
  合并权限）。
- PR #12：https://gitea.fleet.local:8443/dev/manager/pulls/12
- 卡已挪 `testing`，`pr_url` 已挂。

## 范围外（留给后续）

- 「createIdentity 丢弃一次性 key」缺口：在 P5-6 未合并分支的 `src/cli/project.ts`，待 P5-6 合并后修
  （`dacfleet project new` 签身份后要把 key 投递给下游）。
- 真实 onboarding 一个桥（真发三把凭据 + 真建卡/派工/合并演练）需要 PO 拍板 + admin key + `BRAIN_TOKEN` +
  gitea 管理员 token；本卡只交付手册与机制，不对生产实跑。
