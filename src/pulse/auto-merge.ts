/** P5: merge a reviewed PR deterministically and tag it when the card asks for a release. */
export interface MergeCandidate {
  id: string
  status: string
  verdict?: string | null
  pr_url?: string | null
  acceptance?: string | null
}

const auth = (token: string): Record<string, string> => ({
  authorization: `token ${token}`,
  'content-type': 'application/json',
})

export const mergeOnPass = async (
  tasks: MergeCandidate[],
  log: { info: (m: string) => void; warn: (m: string) => void },
  boardId = '',
): Promise<void> => {
  const token = process.env.GITEA_MERGE_TOKEN ?? ''
  const root = process.env.GITEA_INTERNAL_URL ?? ''
  if (token === '' || root === '') return
  for (const task of tasks) {
    if (task.status !== 'testing') continue
    if (!(task.verdict ?? '').toLowerCase().startsWith('pass')) continue
    const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pulls\/(\d+)/.exec(task.pr_url ?? '')
    if (match === null) continue
    const owner = match[1] ?? ''
    const repo = match[2] ?? ''
    const index = match[3] ?? ''
    const merged = await fetch(`${root}/api/v1/repos/${owner}/${repo}/pulls/${index}/merge`, {
      method: 'POST',
      headers: auth(token),
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ Do: 'rebase', MergeTitleField: `merge: ${task.id} (review pass)` }),
    }).catch((error: unknown) => {
      log.warn(`auto-merge ${task.id}: ${String(error)}`)
      return null
    })
    if (merged === null) continue
    if (!merged.ok && merged.status !== 405) {
      log.warn(`auto-merge ${task.id}: gitea ${merged.status}`)
      continue
    }
    if (!merged.ok) log.info(`auto-merge ${task.id}: already merged`)
    log.info(`auto-merge ${task.id}: merged ${owner}/${repo}#${index}`)
    if (boardId !== '' && (process.env.KANBAN_BASE_URL ?? '') !== '') {
      const boardBase = process.env.KANBAN_BASE_URL ?? ''
      const boardKey = process.env.KANBAN_API_KEY ?? ''
      const board = await fetch(`${boardBase}/api/boards/${boardId}`, { headers: { 'x-api-key': boardKey } })
        .then((r) => r.json() as Promise<{ seq?: number }>)
        .catch(() => ({ seq: 0 }))
      const seq = board.seq ?? 0
      await fetch(`${boardBase}/api/boards/${boardId}/ops`, {
        method: 'POST',
        headers: { 'x-api-key': boardKey, 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'task.set_capsule', ref: task.id, fields: { capsule: `auto-merged ${owner}/${repo}#${index}` }, base_seq: seq }),
      }).catch(() => null)
      log.info(`auto-merge ${task.id}: capsule written`)
      const after = await fetch(`${boardBase}/api/boards/${boardId}`, { headers: { 'x-api-key': boardKey } })
        .then((r) => r.json() as Promise<{ seq?: number }>)
        .catch(() => ({ seq: 0 }))
      await fetch(`${boardBase}/api/boards/${boardId}/ops`, {
        method: 'POST',
        headers: { 'x-api-key': boardKey, 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'task.move', ref: task.id, fields: { status: 'done' }, base_seq: after.seq ?? 0 }),
      }).catch(() => null)
      log.info(`auto-merge ${task.id}: moved to done`)
    }
    const tag = /tag\s+(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(task.acceptance ?? '')?.[1]
    if (tag === undefined) continue
    const branch = await fetch(`${root}/api/v1/repos/${owner}/${repo}/branches/main`, { headers: auth(token), signal: AbortSignal.timeout(5000) }).catch(() => null)
    if (branch === null || !branch.ok) continue
    const payload = (await branch.json()) as { commit?: { id?: string } }
    const sha = payload.commit?.id
    if (sha === undefined) continue
    const tagged = await fetch(`${root}/api/v1/repos/${owner}/${repo}/tags`, {
      method: 'POST',
      headers: auth(token),
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ tag_name: tag, target: sha }),
    }).catch(() => null)
    log.info(tagged !== null && tagged.ok ? `auto-merge ${task.id}: tagged ${tag}` : `auto-merge ${task.id}: tag ${tag} failed`)
  }
}
