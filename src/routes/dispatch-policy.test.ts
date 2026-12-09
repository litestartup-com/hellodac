import assert from 'node:assert/strict'
import test from 'node:test'
import { mergePolicyIntoYaml } from '../routes/dispatch-policy.js'
import { rolePolicySchema } from '../config.js'

test('mergePolicyIntoYaml: edits the right role and keeps the rest', () => {
  const text = [
    'projects:',
    '  dac:',
    '    name: dac',
    '    board_id: dac',
    '    policy:',
    '      worker:',
    '        enabled: false',
    '        windows: []',
  ].join('\n')
  const merged = mergePolicyIntoYaml(text, 'dac', 'worker', {
    enabled: true,
    windows: [{ from: '18:00', to: '09:00' }],
    cooldown_min: 10,
  })
  assert.match(merged, /enabled: true/)
  assert.match(merged, /18:00/)
  assert.match(merged, /board_id: dac/)
})

test('mergePolicyIntoYaml: creates the project node when absent', () => {
  const merged = mergePolicyIntoYaml('projects: {}\n', 'kb', 'reviewer', { enabled: true, windows: [], cooldown_min: 10 })
  assert.match(merged, /kb:/)
  assert.match(merged, /enabled: true/)
})


test("rolePolicySchema accepts a cross-midnight window (the regex must be single-backslash)", () => {
  const r = rolePolicySchema.parse({ enabled: true, windows: [{ from: "18:00", to: "09:00" }], cooldown_min: 10 })
  assert.deepEqual(r.windows, [{ from: "18:00", to: "09:00" }])
})