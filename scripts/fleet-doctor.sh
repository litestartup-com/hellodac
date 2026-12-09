#!/usr/bin/env bash
# fleet-doctor — find and clear the two failure modes that took the fleet down on 2026-11-18:
#   1. orphaned node processes (a container was removed but its process/shim kept running and kept
#      talking to docker with the old config);
#   2. duplicate manager processes (an old manager container's process outliving its container).
# It only reads by default; pass --fix to kill orphans and remove stale dac-node containers.
#
# Usage: fleet-doctor.sh [--fix] [--prune]
#   --fix    kill orphaned dac-node / manager processes
#   --prune  also remove dac-node-* containers that the config no longer defines
set -uo pipefail
FIX=0; PRUNE=0
for a in "$@"; do case "$a" in --fix) FIX=1;; --prune) PRUNE=1;; esac; done

log() { echo "$*"; }

current_manager_id=$(docker inspect -f '{{.Id}}' dacfleet-manager 2>/dev/null || true)
log "current manager container: ${current_manager_id:0:12}"

# cgroup of a pid → container id (or empty)
container_of_pid() {
  local pid="$1"
  grep -oE '[0-9a-f]{64}' "/proc/$pid/cgroup" 2>/dev/null | head -1
}

# 1) orphan node processes (dsh node inside a removed container)
log "== node processes =="
for pid in $(pgrep -f 'bin\.js --profile dac-node' 2>/dev/null); do
  cid=$(container_of_pid "$pid")
  if [ -n "$cid" ] && ! docker ps -a --no-trunc --format '{{.ID}}' | grep -q "^$cid"; then
    log "  orphan node process pid=$pid container=${cid:0:12} (container gone)"
    [ "$FIX" = "1" ] && kill -9 "$pid" 2>/dev/null && log "    killed"
  fi
done

# 2) duplicate manager processes (a manager process whose container is not the current one and is gone)
log "== manager processes =="
for pid in $(pgrep -f 'dist/index\.js' 2>/dev/null); do
  cid=$(container_of_pid "$pid")
  [ -z "$cid" ] && continue
  [ "$cid" = "$current_manager_id" ] && continue
  if ! docker ps -a --no-trunc --format '{{.ID}}' | grep -q "^$cid"; then
    log "  orphan manager pid=$pid container=${cid:0:12} (container gone)"
    [ "$FIX" = "1" ] && { kill -9 "$pid" 2>/dev/null; kill -9 "$(ps -o ppid= -p "$pid" | tr -d ' ')" 2>/dev/null; log "    killed"; }
  else
    log "  WARNING: a second live manager container exists: ${cid:0:12} pid=$pid"
  fi
done

# 3) stale node containers (not in the config)
if [ "$PRUNE" = "1" ]; then
  expected=$(python3 - <<'PY' 2>/dev/null
import yaml
cfg = yaml.safe_load(open('/app/fleet/compose/manager.config.yaml', encoding='utf-8'))
print(' '.join('dac-node-' + a for a in cfg.get('agents', {})))
PY
)
  log "== stale node containers (expected: ${expected:-none}) =="
  for name in $(docker ps -a --format '{{.Names}}' | grep '^dac-node-' || true); do
    case " $expected " in *" $name "*) ;; *) log "  stale: $name"; [ "$FIX" = "1" ] && docker rm -f "$name" >/dev/null 2>&1 && log "    removed";; esac
  done
fi

log "done (fix=$FIX prune=$PRUNE)"
