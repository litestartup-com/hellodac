import assert from 'node:assert/strict'
import test from 'node:test'
import { inWindow, parseWindow, shiftWindow, toLocalWindow, toUtcWindow, windowLabel } from './window.js'

/** a Date at the given UTC wall time */
const utc = (hh: number, mm = 0): Date => new Date(Date.UTC(2026, 10, 23, hh, mm))

test('inWindow: empty list means always allowed', () => {
  assert.equal(inWindow([], utc(3)), true)
  assert.equal(inWindow([], utc(15)), true)
})

test('inWindow: same-day UTC window', () => {
  const windows = [{ from: '10:00', to: '16:00' }]
  assert.equal(inWindow(windows, utc(10, 0)), true)
  assert.equal(inWindow(windows, utc(12, 0)), true)
  assert.equal(inWindow(windows, utc(15, 59)), true)
  assert.equal(inWindow(windows, utc(16, 0)), false)
  assert.equal(inWindow(windows, utc(9, 59)), false)
})

test('inWindow: cross-midnight UTC window 10:00–01:00 (the stored night band)', () => {
  const windows = [{ from: '10:00', to: '01:00' }]
  assert.equal(inWindow(windows, utc(23, 59)), true)
  assert.equal(inWindow(windows, utc(0, 30)), true)
  assert.equal(inWindow(windows, utc(9, 0)), false) // 09:00Z = 17:00 +08, inside the closed band
  assert.equal(inWindow(windows, utc(12, 0)), true)
})

test('shiftWindow: UTC ↔ local conversions', () => {
  // stored UTC night band 10:00–01:00 → viewed from UTC+8 → 18:00–09:00
  assert.deepEqual(toLocalWindow({ from: '10:00', to: '01:00' }, 480), { from: '18:00', to: '09:00' })
  // and back
  assert.deepEqual(toUtcWindow({ from: '18:00', to: '09:00' }, 480), { from: '10:00', to: '01:00' })
  // the user's two local windows 00:00–09:00 & 18:00–00:00 (+08) → UTC 16:00–01:00 & 10:00–16:00
  assert.deepEqual(toUtcWindow({ from: '00:00', to: '09:00' }, 480), { from: '16:00', to: '01:00' })
  assert.deepEqual(toUtcWindow({ from: '18:00', to: '00:00' }, 480), { from: '10:00', to: '16:00' })
  // a same-day window that crosses midnight after shifting stays correct (cross falls out of f > t)
  assert.deepEqual(shiftWindow({ from: '23:00', to: '02:00' }, 240), { from: '03:00', to: '06:00' })
})

test('parseWindow: rejects garbage and zero-length', () => {
  assert.equal(parseWindow({ from: '9:0', to: '10:00' }), null)
  assert.equal(parseWindow({ from: '24:00', to: '10:00' }), null)
  assert.equal(parseWindow({ from: '10:00', to: '10:00' }), null)
  assert.deepEqual(parseWindow({ from: '10:00', to: '01:00' }), { fromMin: 600, toMin: 60, cross: true })
})

test('windowLabel: marks cross-midnight', () => {
  assert.equal(windowLabel({ from: '18:00', to: '09:00' }), '18:00–次日 09:00')
  assert.equal(windowLabel({ from: '18:00', to: '00:00' }), '18:00–24:00')
  assert.equal(windowLabel({ from: '09:00', to: '12:00' }), '09:00–12:00')
})
