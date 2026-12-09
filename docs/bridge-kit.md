# 桥接入包（Bridge Access Kit）

> 适用对象：需要与 dac 车队交互、但**不在车队内、没有 manager 页面入口**的外部集成方（后称「桥」）。
> 一句话：桥 = 一个只凭 **API 凭据** 干活的外部 agent，能干五件事——建卡 / 派工 / 看状态 / 汇报 / 受托合并。
> 车队侧只给它三把钥匙 + 一份手册；人只留「合并 / 发版」两个闸（见 §6）。

## 1. 桥是什么

桥不是车队里的 agent（不占 `agents[]`、不派生容器、不挂工作区），它是一段跑在**外部**的进程，
用下表的凭据直接调用车队的三个 HTTP 面：

| 面 | 基址 | 用途 |
| --- | --- | --- |
| 看板（kanban 2.0） | `https://board.fleet.local:8443` | 建卡、看状态、汇报（写回看板） |
| manager 内部 API | `http://<manager>/api/internal/*` | 派工、看 agent 与预算 |
| Gitea | `https://gitea.fleet.local:8443` | 受托合并（把评审通过的 PR 合进 main） |

三条红线（写进本手册，桥必须照做，否则凭据被吊销）：

1. **只走 API，绝不直接改库/改数据文件**——看板只走 op 流（`POST /api/boards/<板>/ops`），没有整表覆盖。
2. **凭据只进变量、绝不打印、绝不写进任何文件、绝不进 git**。
3. **人只留合并/发版两闸**（§6）：桥可以开分支、开草稿 PR、汇报，但**不能自己点合并**（合并是受托动作，
   见 §4.5，且只在受托场景按约定执行），**不能打 tag / 发版**。

## 2. 凭据集（三种，各管一个面）

| # | 凭据 | 管哪个面 | 落点 | 形 |
| --- | --- | --- | --- | --- |
| 1 | **看板 key** | 看板 API | `x-api-key: <key>` 头 | `POST /api/identities` 返回的一次性明文 `key`（只存 hash） |
| 2 | **manager 派工 token** | manager 内部 API | `x-brain-token: <token>` 头 | manager `.env` 的 `BRAIN_TOKEN` |
| 3 | **gitea 凭据** | Gitea API（受托合并） | `Authorization: token <token>` 头 | Gitea 个人 token，**只授目标仓写权限** |

三种凭据**各管一个面、互不通用**：看板 key 打不开 manager，manager token 打不开看板，gitea token 两者都不认。
这正是「凭据隔离」：桥泄露其中一把，只影响一个面，且每把都能单独吊销。

## 3. 凭据获取（逐条，命令可直接抄）

### 3.1 看板 key —— `POST /api/identities`（需已有 admin 身份）

用一把已有的全局 admin key 调用看板，给桥签一个 agent 身份并当场拿到一次性 key：

```bash
KANBAN_ADMIN_KEY=$(cat /run/secrets/kanban-admin-key)     # 车队侧已持有，绝不打印
curl -sk -m 15 -X POST -H "x-api-key: $KANBAN_ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"bridge-<n>","type":"agent","role":"member","board":"dac","machine":"bridge-<n>"}' \
  https://board.fleet.local:8443/api/identities
# → {"ok": true, "id": "bridge-<n>", "type": "agent", "role": "member", "key": "<一次性明文>", "machine": "..."}
unset KANBAN_ADMIN_KEY
```

要点：

- 返回体里的 `key` 是**一次性明文**，看板只落它的 hash；错过就没了，只能再 `POST /api/keys` 补发。
- `role` 必须是 `member`（不是 `worker`）：建卡（`task.add`）需要 member 及以上；worker 只能领卡/还卡，
  不能建卡、不能 set_verdict。见 §4.1。
- 补发钥匙：`POST /api/keys`，body `{"identity_id": "bridge-<n>"}`，返回 `{"ok": true, "key": "..."}`。
- 越权负例（非 admin 调它）→ `403 {"ok": false, "error": "only an admin may create identities"}`。

### 3.2 manager 派工 token —— 车队 `.env` 的 `BRAIN_TOKEN`

桥自己不发这个 token，它由车队在 manager 的 `.env` 里配置（值经加密存储），随车队部署下发。
桥拿到后只读进变量：

```bash
BRAIN_TOKEN=$(cat /run/secrets/brain-token)   # 绝不打印
```

### 3.3 gitea 凭据 —— Gitea 个人 token（只授目标仓写权限）

车队在 Gitea 建一个专用账号（如 `bridge-<n>`），发一个 token，并把它加为**目标仓的写协作者**
（只授受托合并需要的那一个仓，不授 org 级、不授管理权限）。桥侧：

```bash
GITEA_TOKEN=$(cat /run/secrets/gitea-token)   # 绝不打印
```

## 4. 桥上岗令（五件事的操作手册）

> 自签证书环境：所有 curl 都带 `-k`；用 shell 里的 curl，**不要用 web_fetch**（它拒绝私网地址、且只能 GET）。

### 4.1 建卡 —— `task.add`（看板 op 流）

```bash
KEY=$(cat /run/secrets/kanban-key)
H="x-api-key: $KEY"; B=https://board.fleet.local:8443
SEQ=$(curl -sk -m 15 -H "$H" $B/api/boards/dac | python3 -c 'import sys,json;print(json.load(sys.stdin)["seq"])')
curl -sk -m 15 -X POST -H "$H" -H 'Content-Type: application/json' \
  -d "{\"op\":\"task.add\",\"ref\":\"<卡号>\",\"fields\":{\"id\":\"<卡号>\",\"title\":\"...\",\"projects\":[\"<子项目标签>\"],\"acceptance\":\"...\",\"status\":\"todo\",\"hours\":0,\"desc\":\"...\"},\"base_seq\":$SEQ}" \
  $B/api/boards/dac/ops
unset KEY H B SEQ
```

- 每写一条 op 都要先读一次板拿最新 `seq` 做 `base_seq`（乐观锁）；`409` = 有人先写了，重读再发。
- 必填 `id`、`title`；`projects` 是子项目标签数组；`acceptance` 是验收标准（没有验收的卡 agent 不领）。
- 权限：member 及以上；worker 调 `task.add` 会被拒并写一条 `denied` 审计（不静默 403）。

### 4.2 派工 —— `POST /api/internal/dispatch`（manager 内部 API）

```bash
BRAIN_TOKEN=$(cat /run/secrets/brain-token)
curl -sk -m 30 -X POST -H "x-brain-token: $BRAIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"kanban-dev-1","prompt":"<上岗令正文，≤20000 字节>"}' \
  http://<manager>/api/internal/dispatch
unset BRAIN_TOKEN
```

- 只接受**私网来源**（loopback / RFC1918），公网直连一律 403。
- 派工前先看 agent 与预算：`GET /api/internal/agents`（返回每个 agent 的 `busy` 与每项目 `brainBudget`），
  预算见底时派工会被拒并告警（P5-7），桥要如实把「预算不足」报回去，不要硬派。
- 派工正文就是上岗令，规则见车队 `AGENTS.md` 与 `docs/.dac/GLOSSARY.md`。

### 4.3 看状态 —— 看板读接口

```bash
KEY=$(cat /run/secrets/kanban-key)
H="x-api-key: $KEY"; B=https://board.fleet.local:8443
curl -sk -m 15 -H "$H" $B/api/boards/dac          # 单板全量：{board, tasks[], milestones[], seq}
curl -sk -m 15 -H "$H" $B/api/overview            # 跨板汇总 + 我的未完成
curl -sk -m 15 -H "$H" $B/api/my-tasks            # 指派给我的卡（跨板）
curl -sk -m 15 -H "$H" $B/api/me                  # 我是谁 + 各板角色
unset KEY H B
```

### 4.4 汇报 —— 写回看板（op 流）

桥把结果写回看板，用 `task.link_ext` 挂 PR、`task.move` 挪列、`task.edit` 补说明；**不写 verdict**（那是
reviewer 的活，桥不是 reviewer）：

```bash
# 挂 PR
curl -sk -m 15 -X POST -H "$H" -H 'Content-Type: application/json' \
  -d "{\"op\":\"task.link_ext\",\"ref\":\"<卡号>\",\"fields\":{\"pr_url\":\"<PR 地址>\"},\"base_seq\":$SEQ}" \
  $B/api/boards/dac/ops
# 挪列（todo/testing/done）
curl -sk -m 15 -X POST -H "$H" -H 'Content-Type: application/json' \
  -d "{\"op\":\"task.move\",\"ref\":\"<卡号>\",\"fields\":{\"status\":\"testing\"},\"base_seq\":$SEQ}" \
  $B/api/boards/dac/ops
```

### 4.5 受托合并 —— Gitea API（只在受托场景）

桥**默认不合并**。仅当车队明确委托（受托）时才合并评审通过的 PR：

```bash
GITEA_TOKEN=$(cat /run/secrets/gitea-token)
curl -sk -m 30 -X POST -H "Authorization: token $GITEA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"Do":"merge"}' \
  https://gitea.fleet.local:8443/api/v1/repos/dev/<repo>/pulls/<n>/merge
unset GITEA_TOKEN
```

- main 是保护分支：直推被服务端拒（`pre-receive hook declined`），**只能走 PR**；桥的合并 = 替车队点「合并 PR」，
  不直推、不改保护设置、不 `--force`。
- 打 tag / 发版**永远不是桥的活**（见 §6）。

## 5. 桥独立部署

桥不属于车队：它**不在** manager 的 `agents[]`、**不占**项目模板名额、**页面无入口**（`GET /api/internal/agents`
里看不到它）。部署要点：

1. 桥进程跑在车队外（自己的机器/容器），只持有 §2 三把凭据，装在只读 secret 挂载里（0600，root:root，
   与车队 agent 同款「可读不可写」约定）。
2. 凭据只经环境变量/secret 文件进入进程，**绝不**写进镜像、git、日志、argv（`ps` 可见 argv，别把 key 放命令行）。
3. 自签证书：客户端要么 `rejectUnauthorized:false`（等价 curl `-k`），要么装车队根证书。
4. 桥不派生节点、不碰 docker.sock、不碰车队工作区——它只发 HTTP 请求。

## 6. 边界（人只留两闸）

| 桥能做 | 桥**不能**做 |
| --- | --- |
| 建卡、派工、看状态、汇报（link_ext/move/edit） | 写 verdict（reviewer 的活） |
| 受托合并（车队明确委托时） | 直推 main / 改分支保护 / force push |
| 开分支、开草稿 PR | 打 tag、发版（人闸） |
| 读 agent 与预算（`/api/internal/agents`） | 管理操作（改凭据/配置/删数据） |

一句话：**桥负责流水线的日常转动；「合并」与「发版」两道闸永远留在人手里**（受托合并也只是替人点那一下，
不改变闸的位置）。

## 7. 负例（凭据缺失/错误时，报错必须清晰）

| 场景 | 实测/预期输出 |
| --- | --- |
| 看板：不带 key | `401 {"ok": false, "error": "no credentials: send Authorization: Bearer <token> or x-api-key"}` |
| 看板：错 key | `401 {"ok": false, "error": "unknown or revoked api key"}` |
| 看板：worker 建卡 | `403` 拒绝 + 写一条 `result=denied` 审计（不静默） |
| manager：公网直连 | `403 {"error":"private_network_only", ...}` |
| manager：`BRAIN_TOKEN` 未配 | `503 {"error":"brain_disabled","hint":"BRAIN_TOKEN is not set in .env"}` |
| manager：错 token | `401 {"error":"unauthorized"}` |
| gitea：错 token / 无写权限 | `401`（错 token）/ `403`（无权限，合并按钮灰、API 拒） |

设计约定：**桥在凭据缺失/错误时必须把上面这种「一眼能看出缺哪把钥匙」的错误原样报回**，不要吞成一句
「请求失败」——否则车队侧无法判断是该补发 key、配 token 还是加 gitea 权限。

## 8. 实测记录（哪些 live 验过、哪些 code-derived）

| 命令/断言 | 状态 | 证据 |
| --- | --- | --- |
| `GET /api/boards/dac` 读板 | ✅ live | 返回 80 卡 + seq=312 |
| `GET /api/me` | ✅ live | `{"identity":{"id":"kanban-dev-1","type":"agent"},"roles":{"dac":"worker"}}` |
| `GET /api/overview` | ✅ live | `{"boards":[{"board":"dac","by_status":{"done":52,"testing":8,"todo":20}}]}` |
| `GET /api/my-tasks` | ✅ live | 返回 22 条我名下的卡 |
| 不带 key 读板 | ✅ live | `no credentials: ...` |
| 错 key 读板 | ✅ live | `unknown or revoked api key` |
| worker 调 `POST /api/identities`（越权） | ✅ live | `403 {"ok": false, "error": "only an admin may create identities"}` |
| `POST /api/identities` 返回 `key` 字段 | 代码核对 | `server.py create_identity`：`return {..., "key": key_plain, ...}` |
| `POST /api/internal/dispatch` 形状 | 代码核对 | `src/routes/internal.ts`：`dispatchBody = {agentId, prompt, chatId?, sourceChatId?}`，`brainGate` 三道拒因 |
| 看板 op 名与权限矩阵 | 代码核对 | `engine.py OPS` + `server.py _allowed/_op_perm` |

> 我（kanban-dev-1）是 worker 身份，没有 admin key、没有 `BRAIN_TOKEN`、没有 gitea 合并权限，所以
> §3.1/§4.2/§4.5 的三条写命令是**代码核对**而非 live 实跑；§4.1/§4.4 的读接口与负例已 live 实测。
