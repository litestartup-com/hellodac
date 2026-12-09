# AGENTS.md

## Fleet 变更红线（改动本仓库前必读）

修改本仓库任何东西之前，先读 fleet 变更协议与开发最佳实践：
- `dev/dac-hive-docs` → `hive/ops/FLEET-CHANGE-PROTOCOL.md`（变更协议）
- `dev/dac-hive-docs` → `hive/knowledge/development-best-practices.md`（开发最佳实践，fleet 相关项目强制套用）
（clone：https://gitea.ohdsh.com/dev/dac-hive-docs.git）

要点：① **权威分支是 `main`**（trunk-based：从 main 开短分支 feat-x/fix-x，PR+评审后合并回 main，合并后删分支）；② 只从干净已提交树构建镜像，commit hash 写进镜像 label；③ 发布必须走 分支→PR→评审→合并→指纹→备份→切换→验证→回填协议 §1/§5；④ 禁止 docker cp / 手改容器 / force-push；⑤ 里程碑打语义化 tag（如 fleet-v3.0.0）并回填协议台账。

