import assert from 'node:assert/strict'
import test from 'node:test'
import { inWindow, parseWindow, windowLabel } from './window.js'

/** build a Date at Shanghai wall time (UTC+8) */
const sh = (hh: number, mm = 0): Date => new Date(Date.UTC(2026, 10, 23, hh - 8, mm))

test('inWindow: empty list means always allowed', () => {
  assert.equal(inWindow([], sh(3)), true)
  assert.equal(inWindow([], sh(15)), true)
})

test('inWindow: ordinary window 18:00–09:00 crosses midnight (23:59 and 00:01 inside)', () => {
  const windows = [{ from: '18:00', to: '09:00' }]
  assert.equal(inWindow(windows, sh(18, 0)), true) // boundary start
  assert.equal(inWindow(windows, sh(23, 59)), true)
  assert.equal(inWindow(windows, sh(0, 1)), true)
  assert.equal(inWindow(windows, sh(8, 59)), true)
  assert.equal(inWindow(windows, sh(9, 0)), false) // boundary end excluded
  assert.equal(inWindow(windows, sh(12, 0)), false)
  assert.equal(inWindow(windows, sh(17, 59)), false)
})

test('inWindow: same-day window and multiple windows union', () => {
  const windows = [
    { from: '09:00', to: '12:00' },
    { from: '14:00', to: '18:00' },
  ]
  assert.equal(inWindow(windows, sh(10)), true)
  assert.equal(inWindow(windows, sh(13)), false)
  assert.equal(inWindow(windows, sh(15)), true)
  assert.equal(inWindow(windows, sh(19)), false)
})

test('parseWindow: rejects garbage and zero-length', () => {
  assert.equal(parseWindow({ from: '9:0', to: '10:00' }), null)
  assert.equal(parseWindow({ from: '24:00', to: '10:00' }), null)
  assert.equal(parseWindow({ from: '10:00', to: '10:00' }), null)
  assert.deepEqual(parseWindow({ from: '18:00', to: '09:00' }), { fromMin: 1080, toMin: 540, cross: true })
})

test('windowLabel: marks cross-midnight', () => {
  assert.equal(windowLabel({ from: '18:00', to: '09:00' }), '18:00–09:00（跨午夜）')
  assert.equal(windowLabel({ from: '09:00', to: '12:00' }), '09:00–12:00')
})
