# k2-P5-6 — kit CLI：dacfleet project new + 团队模板（kanban-dev-1）

## 理解

本卡在 manager 仓（fleet 子项目）补上 kit CLI 的 `dacfleet project new`：把「建一个项目群」从
手工改 YAML + 看板 + Gitea 变成一条幂等命令。P5-3 的 `POST /api/projects` 故意把外部副作用留给 kit
（manager 拥有声明、kit 拥有创建），本卡就是那个 kit 侧的一半。

五步按序（验收 ①）：

1. `board.add` 建看板（一板 = 一项目群）
2. Gitea 建 org
3. 签身份：按模板给每个 agent 建板身份 + 发钥匙 + 授权入板
4. `POST /api/projects`（P5-3）
5. `POST /api/projects/:id/agents`（P5-4）按模板起队

## 做法

- `src/cli/project.ts`：`parseProjectNewArgs`（纯，负例清晰）、`boardRoleFor`（brain/reviewer=member、
  dev=worker）、`planProjectNew`（模板 → 身份列表，身份 id 用 P5-4 的 `<id>-<role>-<n>`）、
  `resolveTemplate`（内置 + 自定义）、`applyProjectNew`（幂等 orchestrate，每步 ensure）、
  `buildClients`（真实 board/Gitea/manager HTTP 客户端，env 取凭据）、`main`。
- `package.json` 加 `"project": "tsx src/cli/project.ts"`。
- `src/cli/project.test.ts` 15 条：arg 解析（正/负）、角色映射、plan、模板解析、apply（fresh/rerun/partial）、
  2 条 live 客户端 CSRF 实测（见「打回修复」）。

## 踩坑

1. **凭据只走环境变量，绝不上 argv/不进 git**：`KANBAN_ADMIN_KEY` / `GITEA_TOKEN` / `MANAGER_USER`+`MANAGER_PASS`
   全从 env 读；CLI 报错时也绝不回显值。
2. **manager 登录是 cookie（`mgr_sid`）不是 bearer**：`POST /api/login` 返回 `Set-Cookie: mgr_sid=...`，
   后续 `POST /api/projects` 要带 `Cookie: mgr_sid=...`。project/identity 没有廉价读端点（没有
   `GET /api/projects`），「已存在」探测靠 create 端的 409/「already exists」吞掉（不重复建、不报错）。
3. **P5-4 的身份 id 命名要对齐**：板身份 id 必须是 `<project-id>-<role>-<n>`（P5-4 `planProjectAgents`
   生成的 agent id），否则板身份和 spawn 出来的节点对不上；board role 映射 brain/reviewer→member、dev→worker。
4. **自签 TLS**：board/Gitea 都是自签证书，`https.request` 用 `rejectUnauthorized: !insecure`，由
   `*_INSECURE=1` 环境变量控制（等价 curl 的 `-k`）。
5. **base 要取 `origin/main`，别用本地 `main`**：CLI 依赖 P5-2 的 `BUILTIN_TEMPLATES`，而 P5-4/P5-5 已并入
   fleet 的 Gitea main（`d676ddf`）；本地 `main` ref 是上游 hellodac 的旧快照、不含 P5 项目特性。开分支用
   `git checkout -b task/k2-P5-6-... origin/main`。
6. **工作区里有过一个不是我起的 interactive rebase**（把 P5-7 rebase 到 P5-5 合并后的 base），它把我的
   未提交文件 stash 成 `wip(p5-6 kit cli)` 并 reset 了工作树，我的 project.ts/test 一度被清掉、靠重写恢复。
   教训：在 manager 仓动手前先 `git status` 看有没有 in-progress rebase / 别的会话在动这个仓；写完立即 commit
   是唯一能扛住 `git clean`/`reset` 的保护。
7. **`docs/.dac/notes/` 被上游 `.gitignore` 的 `notes/` 模式误伤**：`git add docs/.dac/notes/...` 会静默不加
   （`git check-ignore` 能定位到 `.gitignore:34 notes/`）。k2-P5-13 的笔记是「先于该模式合入」所以已 tracked，
   本卡笔记用 `git add -f` 强制加入。下一个 agent 收尾写笔记时记得 `-f`（或先确认 `git ls-files docs/.dac/notes/`）。

## 打回修复（评审 fail：live 客户端 buildClients 两处硬缺陷）

评审 verdict（fail，kanban-reviewer 独立复核）指出 `buildClients` 两处硬缺陷：

1. **CSRF**：`managerLogin` 只取 `mgr_sid`、不回传 CSRF；而 manager 全站 `makeCsrfHook`（`src/routes/auth.ts`）
   要求非 GET 请求带 `dac_csrf` cookie + `X-CSRF-Token` 头（double submit），否则 `POST /api/projects` /
   `POST /api/projects/:id/agents` 必 403。
2. **幂等不成立**：board v2 `POST /api/identities` 对重复身份返回 `403 {error:"rejected",
   detail:"identity 'x' already exists"}`，而 `createIdentity` 的 `errorOf` 只读 `error` 字段（=`"rejected"`），
   `.includes("already exists")` 恒 false，重跑在身份这步抛异常（破验收 ③）。

修复（`src/cli/project.ts` 的 `buildClients`）：

1. `managerLogin` 不再只挑 `mgr_sid`，改为把登录响应的**全部** `Set-Cookie` 收下（`map(c=>c.split(';')[0]).join('; ')`），
   并把 `dac_csrf` 的值单独解出存 `csrfToken`；缺 `dac_csrf` 直接报错。
2. `manager` 包装层：`Cookie` 头带齐 `mgr_sid`+`dac_csrf`，非 GET（POST）额外加 `X-CSRF-Token`（代码里用
   仓库既有约定的小写 `x-csrf-token`，HTTP 头大小写不敏感，与 `smoke.mjs` / `compose-e2e.mjs` / `ui.js` 一致）。
3. `createIdentity` 新增 `detailOf`（读 `detail` 字段，board v2 把有意义信息放 `detail`），重复身份按
   `403 && detail 含 "already exists"` 吞并；`errorOf` 保持只读 `error`（`createProject`/`spawnTeam` 仍靠
   `error` 精确匹配 `duplicate_project`/`duplicate_agent`，不能混入 detail 破坏精确比较）。

验证（负例实测，非「只能过的检查」）：新增 3 条 live 客户端测试，起真实 `node:http` mock：

- CSRF 正例：`createProject` + `spawnTeam` 走 `makeCsrfHook` 同款 gate 均 201，login 只跑一次（缓存）、零 403。
- CSRF 负例：仅带 `mgr_sid`（旧缺陷行为）→ 403；裸请求（无 cookie/header）→ 403。证明 gate 真实、修复必要。
- 身份幂等：同一身份 `createIdentity` 两次不抛；负例对照——raw POST 重复身份确返回 403 `already exists`
  （证明吞并不是「空检查」）。

## 结果

- `npm ci --include=dev` 后 `npm run typecheck`、`npm run lint`（0 error）、`npm test`（847 tests /
  0 fail / 2 skipped）、`npm run test:coverage`（87.38 / 80.08 / 86.12，过阈值）全绿；`npm run build` 也过。
- `src/cli/project.test.ts`：16 pass / 0 fail。
- PR #10：https://gitea.fleet.local:8443/dev/manager/pulls/10（已 push 修复，卡保持 `testing` 待复审）。

## 范围外（留给后续卡）

- live 一键真机验证（真建板/org/身份/节点）需要 PO 拍板 + 一份 `KANBAN_ADMIN_KEY` 与 Gitea 管理员 token；
  本轮已用「真实 HTTP mock + 负例」实测 CSRF 回路与身份幂等，仍未对生产环境实跑（避免误建真项目群）。
- 评审观察 ③：`createIdentity` 丢弃 board v2 返回的一次性明文 key（`POST /api/identities` 的 `key` 字段），
  签身份只落 hash、无下游投递——评审判定疑属 P5-10 桥接入包（API 凭据集），本卡不实现，仅记录。
