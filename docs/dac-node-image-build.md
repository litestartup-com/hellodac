# dac-node 镜像构建 runbook（可复现）

> 适用对象：fleet 操作员 / 发布人。目标：从**干净已提交树**构建 dac-node 镜像，构建结果可复现、
> 带 commit 指纹，并能事后校验「这个镜像确实是从这棵树构建的」。
> 脚本：`scripts/build-node-image.sh`（本仓，image-build-1 已合入 main）。

## 1. 构建参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_IMAGE` | `node:24-bookworm-slim` | 基础镜像（China 构建可换 `docker.m.daocloud.io/library/node:24-bookworm-slim`） |
| `NPM_REGISTRY` | `https://registry.npmjs.org` | npm 源（China 构建可换 `https://registry.npmmirror.com`） |
| `DSH_VERSION` | `0.2.2-rc.5` | DSH 版本（= `src/dsh-matrix.ts` 首行，check-docs 断言同步） |
| `GATEWAY_REF` | 空 | facade 逐版本解析（0.2.2→`github:litestartup-com/dsh-api-gateway#f73cc2d`，由 `gen-node-profile.mjs` 按 `DSH_VERSION` 映射） |
| tag | `<DSH_VERSION>-<short-sha>`（默认）或 `<DSH_VERSION>-fleet-<machine>-r<N>`（发布） | **不可变**；同一个 tag 永不覆盖 |
| label | `commit=<short-sha>` | 构建时写入镜像 label 的 commit 指纹 |

## 2. 构建命令

```bash
# 默认：tag = <DSH_VERSION>-<short-sha>（内容寻址，不可变）
scripts/build-node-image.sh

# 发布：显式传不可变发布 tag
scripts/build-node-image.sh 0.2.2-rc.5-fleet-rag1-r2
```

脚本内部实际执行的构建（`--platform linux/amd64`，`--label commit=$(git rev-parse --short HEAD)`）：

```bash
docker build --platform linux/amd64 \
  --build-arg DSH_VERSION="${DSH_VERSION}" \
  --label commit=$(git rev-parse --short HEAD) \
  -t "hellodac/dac-node:${TAG}" \
  images/node
```

> 注意：脚本**不写**浮动版本 tag（`hellodac/dac-node:0.2.2-rc.5`，compose/provisioning 拉的默认）。
> 那个 re-tag 归发布步骤（`deploy/deploy-linux.sh` 在推送时一并打）。

## 3. label 校验方法

校验镜像的 commit label 已写入（应打印出短 SHA，而不是空）：

```bash
docker inspect hellodac/dac-node:<tag> \
  --format '{{ index .Config.Labels "commit" }}'
# 期望输出：<short-sha>，例如 9144b5b
```

## 4. 指纹比对方法

把镜像内写入的 commit 指纹与**源树的当前提交**比对，二者一致才算「这个镜像确实从这棵树构建」。

```bash
TAG=0.2.2-rc.5-fleet-rag1-r2                      # 换成实际构建 tag
IMAGE_COMMIT="$(docker inspect "hellodac/dac-node:${TAG}" \
  --format '{{ index .Config.Labels "commit" }}')"
TREE_COMMIT="$(git rev-parse --short HEAD)"         # 在构建时的源树执行
if [ "${IMAGE_COMMIT}" = "${TREE_COMMIT}" ]; then
  echo "fingerprint match: ${IMAGE_COMMIT}"
else
  echo "fingerprint MISMATCH: image=${IMAGE_COMMIT} tree=${TREE_COMMIT}" >&2
  exit 1
fi
```

补充：若需更强指纹（整树内容，而不只是 HEAD 短 SHA），可额外比对镜像的 `git` 提交树完整 SHA 与
镜像 digest——`docker inspect <image> --format '{{.Id}}'` 是内容寻址的 image id，也可作为发布台账里的
不可变指纹记录。

## 5. 红线（本卡与发布纪律）

- 只从**干净已提交树**构建（`git status --porcelain` 为空），否则 label 里的 commit 不能代表树内容。
- 禁止 `docker cp` / 手改容器 / force-push；发布走 分支→PR→评审→合并→指纹→备份→切换→验证→回填协议（`AGENTS.md`）。
- 本 runbook 只给**构建与校验方法**，不执行 `docker build`、不改线上配置、不重启节点——执行归 ops/发布人。
