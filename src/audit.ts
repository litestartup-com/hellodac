/**
 * Hive plan 2 P3: the audit trail -- login success and failure / password change / node operations / backups.
 * Append-only; the row count is bounded by the retention policy (rotation comes later, this version keeps everything).
 */
import { desc } from 'drizzle-orm'
import { schema, type Db } from './db/index.js'

export type AuditKind =
  | 'login_success'
  | 'login_failed'
  | 'password_change'
  | 'node_create'
  | 'node_create_host'
  | 'node_delete'
  | 'node_up'
  | 'node_down'
  | 'node_restart'
  | 'node_access_update'
  | 'node_align_version'
  | 'node_version_change'
  | 'agent_join_issued'
  | 'agent_registered'
  | 'agent_revoked'
  | 'agent_token_rotated'
  | 'agent_update_requested'
  | 'agent_deleted'
  | 'sandbox_mode'
  | 'backup'
  // The outward API (design doc manager/topics/public-api.md): key lifecycle and outward calls.
  | 'api_key_created'
  | 'api_key_revoked'
  | 'api_call'
  // 2026-09-28: the two actions the operator UI gained -- testing a key against the outward door, and
  // writing a service declaration into the truth source. Both are operator actions worth a trail.
  | 'api_key_probed'
  | 'service_applied'
  // 2026-09-29: the three-view refactor adds edit and delete.
  | 'api_key_edited'
  | 'service_deleted'
  // Fleet P5-13: the controlled ops channel -- every call lands exactly one row. The result is the
  // kind (allowed = executed under OPS_EXEC=1, dry-run = validated and returned, denied = refused),
  // and the detail JSON carries op / args / caller / result / rejection reason.
  | 'host_op_allowed'
  | 'host_op_denied'
  | 'host_op_dry_run'
  // Fleet P5-14: the online upgrade chain — one row per accepted call (dry-run or executed); the
  // detail JSON carries the tags, the rollback fact and each step's outcome (upgrade-chain.ts).
  | 'upgrade_chain'
  // Fleet P5-3: the runtime project API -- creating a project and rejecting an unauthorized attempt
  // both leave a trace (acceptance ④: 越权拒绝留痕).
  | 'project_created'
  | 'project_create_denied'
  // Fleet P5-4: spawning a project team from a template, and rejecting an unauthorized attempt, both
  // leave a trace (the same 越权拒绝留痕 discipline as project creation).
  | 'project_agents_spawned'
  | 'project_agents_denied'

export const recordAudit = (db: Db, entry: { actor: string; kind: AuditKind; detail: string }): void => {
  db.insert(schema.auditLog).values({ at: Date.now(), actor: entry.actor, kind: entry.kind, detail: entry.detail }).run()
}

export const listAudit = (db: Db, limit = 200): Array<{ id: number; at: number; actor: string; kind: string; detail: string }> =>
  db.select().from(schema.auditLog).orderBy(desc(schema.auditLog.at)).limit(limit).all()
