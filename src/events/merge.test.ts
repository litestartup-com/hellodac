import assert from 'node:assert/strict'
import test from 'node:test'
import { canAutoMerge, mergePullRequest } from './merge.js'

const green: Parameters<typeof canAutoMerge>[0] = {
  repo: 'litestartup/hellodac',
  prNumber: 7,
  verdict: 'pass',
  testsGreen: true,
  scopeClean: true,
  authorIsFleetWorker: true,
  hasConflicts: false,
  cardAllowsAutoMerge: true,
}

test('canAutoMerge: every condition must hold', () => {
  assert.equal(canAutoMerge(green).ok, true)
  assert.equal(canAutoMerge({ ...green, verdict: 'fail' }).ok, false)
  assert.equal(canAutoMerge({ ...green, testsGreen: false }).ok, false)
  assert.equal(canAutoMerge({ ...green, scopeClean: false }).ok, false)
  assert.equal(canAutoMerge({ ...green, authorIsFleetWorker: false }).ok, false)
  assert.equal(canAutoMerge({ ...green, hasConflicts: true }).ok, false)
  assert.equal(canAutoMerge({ ...green, cardAllowsAutoMerge: false }).ok, false)
  const reasons = canAutoMerge({ ...green, verdict: 'fail', hasConflicts: true }).reasons
  assert.equal(reasons.length, 2)
})

test('mergePullRequest: posts the squash merge and parses gitea errors', async () => {
  const calls: Array<{ url: string; method: string; body: string }> = []
  const ok = await mergePullRequest(
    {
      giteaBaseUrl: 'https://gitea.example/',
      giteaToken: 't',
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method ?? 'GET', body: String(init?.body ?? '') })
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
    },
    'litestartup/hellodac',
    7,
  )
  assert.equal(ok.merged, true)
  assert.equal(calls[0]?.method, 'POST')
  assert.match(calls[0]?.url ?? '', /pulls\/7\/merge$/)
  assert.equal(JSON.parse(calls[0]?.body ?? '{}').Do, 'squash')

  const fail = await mergePullRequest(
    {
      giteaBaseUrl: 'https://gitea.example',
      giteaToken: 't',
      fetchImpl: (async () => new Response(JSON.stringify({ message: 'merge conflict' }), { status: 409 })) as typeof fetch,
    },
    'litestartup/hellodac',
    8,
  )
  assert.equal(fail.merged, false)
  assert.equal(fail.reason, 'merge conflict')
})
