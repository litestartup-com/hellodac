import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  COMPAT_DSH_VERSION, GATEWAY_REF, GATEWAY_REF_LEGACY, GATEWAY_REF_020_1, GATEWAY_REF_020_2, SUPPORTED_DSH,
  defaultDshVersion, resolvePair, pairStatus, isSupportedDsh, dshCompatible, isLegacyDshLine,
  _setMatrixForTest, _resetMatrixForTest,
} from './dsh-matrix.js'

test('Debt P3 regression: the default version is the matrix first row; 0.2.2-rc.5 leads as the verified Node 24 corridor default', () => {
  assert.equal(COMPAT_DSH_VERSION, '0.2.2-rc.5')
  assert.equal(defaultDshVersion(), '0.2.2-rc.5')
  assert.deepEqual(SUPPORTED_DSH.map((p) => p.dsh), ['0.2.2-rc.5', '0.2.1-rc.5', '0.2.0-rc.2', '0.1.5-rc.2', '0.1.2-rc.1'])
  assert.equal(SUPPORTED_DSH[0]?.status, 'verified', 'promoted 2026-11-22: Node24+0.2.2 image, conformance 17/17, worker card loop, question/approval resume on facade v0.2.9')
  assert.equal(SUPPORTED_DSH[1]?.status, 'verified', 'promoted 2026-11-22: 0.2.1 image + conformance 17/17 + question/approval resume on facade v0.2.9')
  assert.equal(SUPPORTED_DSH[2]?.status, 'verified', 'promoted 2026-10-01: bare-metal full chain (smoke --model / cards / manager E2E) + CI compose-e2e on the 0.2.0 image')
  assert.equal(SUPPORTED_DSH[3]?.status, 'verified', 'promoted once the full P3 smoke chain passed')
  assert.equal(SUPPORTED_DSH[4]?.status, 'verified')
  assert.equal(SUPPORTED_DSH[0]?.needsLegacyPeerDeps, undefined, '0.2.2 resolves its own peer line')
  assert.equal(SUPPORTED_DSH[1]?.needsLegacyPeerDeps, undefined, 'the 0.2.1 line pins the three facade peers instead of --legacy-peer-deps (see LEGACY_PEER_PINS)')
  assert.equal(SUPPORTED_DSH[2]?.needsLegacyPeerDeps, true, 'npm strict prerelease peer resolution rejects the 0.2.0 line (the gateway README pairs it with 0.1.5; dsh-facts §18.9)')
  assert.equal(SUPPORTED_DSH[3]?.needsLegacyPeerDeps, true, 'installing 0.1.5 must carry --legacy-peer-deps (dsh-facts §12)')
  assert.equal(SUPPORTED_DSH[4]?.needsLegacyPeerDeps, undefined, '0.1.2 does not need --legacy-peer-deps')
})

test('Debt P3 regression: resolvePair / pairStatus -- a known pairing returns its matrix row, an unknown one returns null', () => {
  assert.deepEqual(resolvePair('0.1.2-rc.1'), { dsh: '0.1.2-rc.1', gateway: GATEWAY_REF_LEGACY, status: 'verified' })
  assert.deepEqual(resolvePair('0.2.0-rc.2'), { dsh: '0.2.0-rc.2', gateway: GATEWAY_REF, status: 'verified', needsLegacyPeerDeps: true })
  assert.deepEqual(resolvePair('0.2.1-rc.5'), { dsh: '0.2.1-rc.5', gateway: GATEWAY_REF_020_1, status: 'verified' })
  assert.deepEqual(resolvePair('0.2.2-rc.5'), { dsh: '0.2.2-rc.5', gateway: GATEWAY_REF_020_2, status: 'verified' })
  assert.equal(pairStatus('0.1.5-rc.2'), 'verified')
  assert.equal(pairStatus('0.2.1-rc.5'), 'verified')
  assert.equal(pairStatus('0.1.1-rc.2'), null)
  assert.equal(resolvePair('0.9.9'), null)
})

test('0.2.0 corridor: the facade ref is per-row -- 0.2.0 pins 398ea94 (facade v0.2.5), 0.2.1/0.2.2 pin f73cc2d (facade v0.2.9), the verified legacy rows stay on b592b4f', () => {
  // A pre-corridor facade on a 0.2.0 host kills the answerer pump silently (3-arg wireStream.open,
  // dsh-facts §18.2): question/approval cards hang forever. 0.2.0 hosts require facade >= 0.2.4;
  // v0.2.5 is pinned because it also restores the assistant/chunk typewriter (§18.13). The 0.2.1/0.2.2
  // rows share facade v0.2.9 (f73cc2d, align-03/06).
  assert.equal(GATEWAY_REF, 'github:litestartup-com/dsh-api-gateway#398ea94')
  assert.equal(GATEWAY_REF_LEGACY, 'github:litestartup-com/dsh-api-gateway#b592b4f')
  assert.equal(GATEWAY_REF_020_1, 'github:litestartup-com/dsh-api-gateway#f73cc2d')
  assert.equal(GATEWAY_REF_020_2, 'github:litestartup-com/dsh-api-gateway#f73cc2d')
  assert.equal(resolvePair('0.2.0-rc.2')?.gateway, GATEWAY_REF)
  assert.equal(resolvePair('0.2.1-rc.5')?.gateway, GATEWAY_REF_020_1)
  assert.equal(resolvePair('0.2.2-rc.5')?.gateway, GATEWAY_REF_020_2)
  assert.equal(resolvePair('0.1.5-rc.2')?.gateway, GATEWAY_REF_LEGACY)
  assert.equal(resolvePair('0.1.2-rc.1')?.gateway, GATEWAY_REF_LEGACY)
})

test('0.2.0 corridor: isLegacyDshLine gates the settings.yaml/patchReload era -- the prerelease dash must match (dsh-facts §18.10)', () => {
  // The §18.10 crash-loop: a `0.1.5.*`-style pattern silently misses "0.1.5-rc.2" (DASH after the
  // patch number), dropping patchReload and boot-crashing the legacy line. The gate must accept
  // both the dash and the dot spelling.
  assert.equal(isLegacyDshLine('0.1.2-rc.1'), true)
  assert.equal(isLegacyDshLine('0.1.5-rc.2'), true)
  assert.equal(isLegacyDshLine('0.1.5'), true, 'a hypothetical dot-spelling release of the same line')
  assert.equal(isLegacyDshLine('0.2.0-rc.2'), false)
  assert.equal(isLegacyDshLine('0.1.7-rc.1'), false, 'the corridor starts at 0.1.7 -- new manifest contract, no patchReload (J1-15)')
  assert.equal(isLegacyDshLine('0.1.55'), false, 'no prefix-collision with the 0.1.5 line')
  assert.equal(isLegacyDshLine('v0.1.5-rc.2'), true, 'v prefix tolerated like resolvePair')
})

test('Debt P3 regression: dshCompatible is now a matrix lookup (tolerating a v prefix)', () => {
  assert.equal(dshCompatible('0.1.2-rc.1'), true)
  assert.equal(dshCompatible('0.1.5-rc.2'), true)
  assert.equal(dshCompatible('0.2.0-rc.2'), true)
  assert.equal(dshCompatible('v0.1.2-rc.1'), true, 'v prefix tolerated')
  assert.equal(dshCompatible('0.1.1-rc.2'), false)
  assert.equal(dshCompatible(null), false)
  assert.equal(isSupportedDsh('0.1.5-rc.2'), true)
})

test('Debt P3: the test injection seam _setMatrixForTest takes effect and can be reset (it is what covers the pending yellow-text path)', () => {
  _setMatrixForTest([{ dsh: '0.1.6-rc.9', gateway: GATEWAY_REF, status: 'pending' }])
  try {
    assert.equal(pairStatus('0.1.6-rc.9'), 'pending')
    assert.equal(pairStatus('0.1.5-rc.2'), null, 'the real matrix row is invisible while overridden')
    assert.equal(dshCompatible('0.1.6-rc.9'), true, 'a pending row is still inside the matrix semantics')
  } finally {
    _resetMatrixForTest()
  }
  assert.equal(pairStatus('0.1.5-rc.2'), 'verified', 'back to the real matrix after the reset')
  assert.equal(pairStatus('0.1.6-rc.9'), null)
})
