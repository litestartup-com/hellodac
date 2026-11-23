/**
 * P10 v3 S4 — conditional auto-merge (capability, OFF by default).
 * A reviewer may merge a PR only when every condition holds (plan §9). The pipeline never calls
 * this module unless `reviewer.auto_merge` is enabled AND the card/verdict carries the green flags;
 * by default humans merge, exactly as today.
 */
export interface MergeCheck {
  repo: string
  prNumber: number
  verdict: string
  testsGreen: boolean
  /** diff touches only files the acceptance scopes (no out-of-scope files) */
  scopeClean: boolean
  /** PR author is a fleet worker, not a human */
  authorIsFleetWorker: boolean
  hasConflicts: boolean
  /** the card explicitly allows auto-merge (the conservative extra gate, plan §15-7) */
  cardAllowsAutoMerge: boolean
}

export const canAutoMerge = (c: MergeCheck): { ok: boolean; reasons: string[] } => {
  const reasons: string[] = []
  if (c.verdict !== 'pass') reasons.push('verdict is not pass')
  if (!c.testsGreen) reasons.push('tests are not green')
  if (!c.scopeClean) reasons.push('diff has out-of-scope files')
  if (!c.authorIsFleetWorker) reasons.push('PR author is not a fleet worker')
  if (c.hasConflicts) reasons.push('PR has conflicts')
  if (!c.cardAllowsAutoMerge) reasons.push('card does not allow auto-merge')
  return { ok: reasons.length === 0, reasons }
}

export interface MergeDeps {
  giteaBaseUrl: string
  giteaToken: string
  fetchImpl?: typeof fetch | undefined
}

export interface MergeResult { merged: boolean; reason: string }

/** POST /api/v1/repos/{owner}/{repo}/pulls/{index}/merge (squash, like the human flow). */
export const mergePullRequest = async (deps: MergeDeps, repo: string, prNumber: number): Promise<MergeResult> => {
  const f = deps.fetchImpl ?? fetch
  const res = await f(`${deps.giteaBaseUrl.replace(/\/+$/, '')}/api/v1/repos/${repo}/pulls/${prNumber}/merge`, {
    method: 'POST',
    headers: { Authorization: `token ${deps.giteaToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ Do: 'squash', delete_branch_after_merge: false }),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 200) return { merged: true, reason: 'merged' }
  let detail = `HTTP ${res.status}`
  try {
    const body = (await res.json()) as { message?: string }
    if (body.message !== undefined) detail = body.message
  } catch {
    /* keep the status-only reason */
  }
  return { merged: false, reason: detail }
}
