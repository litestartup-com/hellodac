/**
 * Policy window display/editing formatting (pure, no DOM, no i18n deps — unit-testable).
 * Storage: "HH:MM" UTC, from > to = cross-midnight, half-open [from, to).
 * Display: 24-hour, midnight end shown as 24:00, cross-midnight ends annotated.
 */

export const pad2 = (n) => String(n).padStart(2, '0')

export const parseHHMM = (s) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s ?? '')
  return m === null ? null : { h: Number(m[1]), min: Number(m[2]) }
}

/** edit → storage: "24:00" ends at midnight are stored as cross-midnight "00:00" */
export const editToStorage = (w) => {
  const to = w.to === '24:00' ? '00:00' : w.to
  return { from: w.from, to }
}

export const isCross = (w) => {
  const f = parseHHMM(w.from)
  const t = parseHHMM(editToStorage(w).to)
  if (f === null || t === null) return false
  return f.h * 60 + f.min > t.h * 60 + t.min
}

/** storage → display annotation for the chip: null | { end: string; badge: string } */
export const displayWindow = (w) => {
  const stored = editToStorage(w)
  const cross = isCross(w)
  if (!cross) return { from: w.from, to: w.to, badge: '' }
  if (stored.to === '00:00') return { from: w.from, to: '24:00', badge: '' } // 当天 24:00 结束
  return { from: w.from, to: stored.to, badge: 'next-day' } // 次日
}
