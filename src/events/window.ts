/**
 * P10 v3 dispatch policy — time windows. Times are always Asia/Shanghai (UTC+8), matching the
 * fleet's operating timezone. `from > to` means the window crosses midnight. An empty window list
 * means "always allowed".
 */

export interface TimeWindow {
  from: string // "HH:MM"
  to: string // "HH:MM"
}

export interface ParsedWindow {
  fromMin: number
  toMin: number
  /** from > to → spans midnight */
  cross: boolean
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

export const parseWindow = (w: TimeWindow): ParsedWindow | null => {
  const f = HHMM.exec(w.from)
  const t = HHMM.exec(w.to)
  if (f === null || t === null) return null
  const fromMin = Number(f[1]) * 60 + Number(f[2])
  const toMin = Number(t[1]) * 60 + Number(t[2])
  if (fromMin === toMin) return null // a zero-length window is nonsense
  return { fromMin, toMin, cross: fromMin > toMin }
}

/** minutes since Shanghai midnight for an instant */
const shanghaiMinutes = (now: Date): number => {
  const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes()
  return (utcMin + 8 * 60) % (24 * 60)
}

export const inWindow = (windows: readonly TimeWindow[], now: Date): boolean => {
  if (windows.length === 0) return true
  const m = shanghaiMinutes(now)
  for (const w of windows) {
    const p = parseWindow(w)
    if (p === null) continue // invalid entries are rejected at config validation; skip defensively
    if (p.cross) {
      if (m >= p.fromMin || m < p.toMin) return true
    } else if (m >= p.fromMin && m < p.toMin) {
      return true
    }
  }
  return false
}

/** human-readable form for the UI, e.g. "18:00–09:00（跨午夜）" */
export const windowLabel = (w: TimeWindow): string => `${w.from}–${w.to}${(parseWindow(w)?.cross ?? false) ? '（跨午夜）' : ''}`
