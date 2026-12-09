# AGENTS.md

## Fleet 变更红线（改动本仓库前必读）

修改本仓库任何东西之前，先读 fleet 变更协议：
`dev/dac-hive-docs` 仓库 → `hive/ops/FLEET-CHANGE-PROTOCOL.md`
（clone：https://gitea.ohdsh.com/dev/dac-hive-docs.git）

要点：① 权威分支是 `feat/event-driven-v3`，禁止从 main 开分支；② 只从干净已提交树构建镜像，commit hash 写进镜像 label；③ 发布必须走 分支→PR→评审→合并→指纹→备份→切换→验证→回填协议 §1/§5；④ 禁止 docker cp / 手改容器 / force-push；⑤ 改完必须回填协议的版本台账与变更记录。
