/**
 * P10 v3 — reviewer auto-merge (pulse v3 §3.2: pass → merge → done, ON by default).
 * The five checks are the safety net: any failure moves the card to blocked instead of merging.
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
}

export const canAutoMerge = (c: MergeCheck): { ok: boolean; reasons: string[] } => {
  const reasons: string[] = []
  if (c.verdict !== 'pass') reasons.push('verdict is not pass')
  if (!c.testsGreen) reasons.push('tests are not green')
  if (!c.scopeClean) reasons.push('diff has out-of-scope files')
  if (!c.authorIsFleetWorker) reasons.push('PR author is not a fleet worker')
  if (c.hasConflicts) reasons.push('PR has conflicts')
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
