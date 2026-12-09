#!/usr/bin/env bash
# Fleet P5-14: the online upgrade chain, callable directly by a human or CI on the host.
#
# Same steps and failure/rollback semantics as `POST /api/internal/upgrade`
# (src/services/upgrade-chain.ts) — build -> staging smoke -> production swap, with an automatic
# rollback to the old tag on the first failing step. Run it from the manager checkout (the directory
# that holds docker-compose.yml, so `docker compose` resolves the production project "dac").
#
# Dry-run: OPS_EXEC unset / "0" (or --dry-run) prints the plan and executes nothing.
# Execute:  OPS_EXEC=1 bash scripts/upgrade-chain.sh --image 1.3.0
#
# The old production tag is read from --rollback-tag, else from MANAGER_VERSION in .env.

set -uo pipefail

IMAGE=""
DRY_RUN=0
ROLLBACK_TAG=""
DSH_VERSION=""
STAGING_PORT=8090
COMPOSE_PROJECT="fleet-staging"
COMPOSE_FILE="docker-compose.staging.yml"
IMAGE_REPO="hellodac/dac-manager"
DSH_PACKAGE="@deepseek-ai/dsh"

usage() {
  cat <<'EOF'
usage: upgrade-chain.sh --image <tag> [--dry-run] [--rollback-tag <tag>] [--dsh-version <ver>] [--staging-port <port>]

  --image <tag>        production tag to deploy (e.g. 1.3.0); the full image is hellodac/dac-manager:<tag>
  --dry-run            force dry-run (print the plan, execute nothing)
  --rollback-tag <tag> the old tag to roll back to (default: MANAGER_VERSION from .env)
  --dsh-version <ver>  also rebuild the node/DSH layer at this version (reserved step)
  --staging-port <n>   staging instance host port (default 8090)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="${2:?--image requires a value}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --rollback-tag) ROLLBACK_TAG="${2:?--rollback-tag requires a value}"; shift 2 ;;
    --dsh-version) DSH_VERSION="${2:?--dsh-version requires a value}"; shift 2 ;;
    --staging-port) STAGING_PORT="${2:?--staging-port requires a value}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

[ -n "$IMAGE" ] || { echo "error: --image is required" >&2; usage; exit 2; }

# The same tag charset rule as host-ops (no slash, lowercase start).
case "$IMAGE" in
  [a-z0-9]*) : ;;
  *) echo "error: image tag must match ^[a-z0-9][a-z0-9._:-]{0,63}$" >&2; exit 2 ;;
esac

case "$STAGING_PORT" in
  ''|*[!0-9]*) echo "error: --staging-port must be an integer" >&2; exit 2 ;;
esac

# Old production tag: --rollback-tag wins, else MANAGER_VERSION from the environment or .env.
OLD_TAG="${ROLLBACK_TAG:-${MANAGER_VERSION:-}}"
if [ -z "$OLD_TAG" ] && [ -f .env ]; then
  OLD_TAG="$(sed -n 's/^[[:space:]]*MANAGER_VERSION=//p' .env | head -1 | tr -d '"'"'"' ')"
fi

plan_step() { printf '  - %-14s %s\n' "$1" "$2"; }

echo "upgrade chain plan:"
echo "  image:   ${IMAGE_REPO}:${IMAGE}"
echo "  old tag: ${OLD_TAG:-<unknown — pass --rollback-tag or set MANAGER_VERSION in .env>}"
echo "  staging: compose project ${COMPOSE_PROJECT}, host port ${STAGING_PORT}"
echo "  steps:"
plan_step "build"         "docker build --pull -t ${IMAGE} ."
plan_step "staging-up"    "docker compose -p ${COMPOSE_PROJECT} -f ${COMPOSE_FILE} up -d --no-deps manager  (MANAGER_VERSION=${IMAGE} STAGING_PORT=${STAGING_PORT})"
plan_step "staging-smoke" "curl -fsS --max-time 10 http://127.0.0.1:${STAGING_PORT}/healthz"
plan_step "deploy-swap"   "docker compose up -d --no-deps manager  (MANAGER_VERSION=${IMAGE})"
if [ -n "$DSH_VERSION" ]; then
  plan_step "upgrade-dsh" "npm install -g ${DSH_PACKAGE}@${DSH_VERSION}"
else
  plan_step "upgrade-dsh" "(reserved — pass --dsh-version to rebuild the node/DSH layer)"
fi

exec_enabled() { [ "${OPS_EXEC:-0}" = "1" ] && [ "$DRY_RUN" = "0" ]; }

if ! exec_enabled; then
  echo
  echo "dry-run: no command executed (set OPS_EXEC=1 to execute, or drop --dry-run)"
  exit 0
fi

rollback() {
  echo "== rollback -> ${OLD_TAG} =="
  if [ -z "$OLD_TAG" ]; then
    echo "error: no old tag known to roll back to" >&2
    return 1
  fi
  MANAGER_VERSION="$OLD_TAG" docker compose up -d --no-deps manager
}

fail() {
  local step="$1"
  echo "step failed: ${step}" >&2
  if rollback; then
    echo "{\"ok\": false, \"rolledBack\": true, \"failedStep\": \"${step}\", \"oldTag\": \"${OLD_TAG}\"}"
  else
    echo "{\"ok\": false, \"rolledBack\": false, \"failedStep\": \"${step}\"}"
  fi
  exit 1
}

run_step() {
  local name="$1"; shift
  echo "== ${name} =="
  "$@"
}

run_step build docker build --pull -t "$IMAGE" . || fail build
MANAGER_VERSION="$IMAGE" STAGING_PORT="$STAGING_PORT" run_step staging-up \
  docker compose -p "$COMPOSE_PROJECT" -f "$COMPOSE_FILE" up -d --no-deps manager || fail staging-up
run_step staging-smoke curl -fsS --max-time 10 "http://127.0.0.1:${STAGING_PORT}/healthz" || fail staging-smoke
MANAGER_VERSION="$IMAGE" run_step deploy-swap docker compose up -d --no-deps manager || fail deploy-swap
if [ -n "$DSH_VERSION" ]; then
  run_step upgrade-dsh npm install -g "${DSH_PACKAGE}@${DSH_VERSION}" || fail upgrade-dsh
fi

echo "{\"ok\": true, \"rolledBack\": false, \"newTag\": \"${IMAGE}\", \"oldTag\": \"${OLD_TAG}\"}"
