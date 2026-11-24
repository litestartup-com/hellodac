import assert from 'node:assert/strict'
import test from 'node:test'
import { displayWindow, editToStorage, isCross, parseHHMM } from './policy-format.js'

test('parseHHMM: strict 24-hour', () => {
  assert.deepEqual(parseHHMM('18:00'), { h: 18, min: 0 })
  assert.equal(parseHHMM('6:00'), null)
  assert.equal(parseHHMM('24:00'), null)
  assert.equal(parseHHMM('18:60'), null)
})

test('editToStorage: 24:00 becomes cross-midnight 00:00', () => {
  assert.deepEqual(editToStorage({ from: '18:00', to: '24:00' }), { from: '18:00', to: '00:00' })
  assert.deepEqual(editToStorage({ from: '00:00', to: '09:00' }), { from: '00:00', to: '09:00' })
})

test('displayWindow: midnight end shows 24:00, next-day ends get a badge', () => {
  assert.deepEqual(displayWindow({ from: '18:00', to: '00:00' }), { from: '18:00', to: '24:00', badge: '' })
  assert.deepEqual(displayWindow({ from: '18:00', to: '09:00' }), { from: '18:00', to: '09:00', badge: 'next-day' })
  assert.deepEqual(displayWindow({ from: '00:00', to: '09:00' }), { from: '00:00', to: '09:00', badge: '' })
})

test('isCross: from > to', () => {
  assert.equal(isCross({ from: '18:00', to: '00:00' }), true)
  assert.equal(isCross({ from: '18:00', to: '24:00' }), true)
  assert.equal(isCross({ from: '18:00', to: '09:00' }), true)
  assert.equal(isCross({ from: '00:00', to: '09:00' }), false)
})
