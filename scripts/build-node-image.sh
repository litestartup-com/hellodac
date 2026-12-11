#!/usr/bin/env bash
# Build the dac-node image from a clean, committed tree with a reproducible identity.
#
# The image is labelled with the commit it was built from and tagged IMMUTABLY:
#   - default:   <DSH_VERSION>-<short-sha>          (content-addressed, reproducible)
#   - published: <DSH_VERSION>-fleet-<machine>-r<N> (release-indexed, e.g. 0.2.2-rc.5-fleet-rag1-r2)
#     pass the published tag as $1.
#
# The floating version tag (hellodac/dac-node:0.2.2-rc.5, what compose/provisioning pull) is
# deliberately NOT written here: that re-tag belongs to the release step, which also pushes.
#
# Usage:
#   scripts/build-node-image.sh
#   scripts/build-node-image.sh 0.2.2-rc.5-fleet-rag1-r2
set -euo pipefail
cd "$(dirname "$0")/.."

DSH_VERSION="${DSH_VERSION:-$(sed -n 's/^ARG DSH_VERSION=\([^[:space:]]*\).*/\1/p' images/node/Dockerfile | head -1)}"
TAG="${1:-${DSH_VERSION}-$(git rev-parse --short HEAD)}"

echo "build-node-image: DSH_VERSION=${DSH_VERSION} tag=${TAG}"
docker build --platform linux/amd64 \
  --build-arg DSH_VERSION="${DSH_VERSION}" \
  --label commit=$(git rev-parse --short HEAD) \
  -t "hellodac/dac-node:${TAG}" \
  images/node
