/**
 * P10 v3 dispatch policy — time windows. Windows are STORED and EVALUATED in UTC (the fleet's data
 * timezone); the UI converts to the browser's local timezone for display and editing. Times are
 * 24-hour "HH:MM". `from > to` means the window crosses midnight.
 */

export interface TimeWindow {
  from: string // "HH:MM" (UTC)
  to: string // "HH:MM" (UTC)
}

export interface ParsedWindow {
  fromMin: number
  toMin: number
  /** from > to → spans midnight */
  cross: boolean
}

export const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

export const parseWindow = (w: TimeWindow): ParsedWindow | null => {
  const f = HHMM.exec(w.from)
  const t = HHMM.exec(w.to)
  if (f === null || t === null) return null
  const fromMin = Number(f[1]) * 60 + Number(f[2])
  const toMin = Number(t[1]) * 60 + Number(t[2])
  if (fromMin === toMin) return null // a zero-length window is nonsense
  return { fromMin, toMin, cross: fromMin > toMin }
}

/** minutes since UTC midnight for an instant */
const utcMinutes = (now: Date): number => now.getUTCHours() * 60 + now.getUTCMinutes()

export const inWindow = (windows: readonly TimeWindow[], now: Date): boolean => {
  if (windows.length === 0) return true
  const m = utcMinutes(now)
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

/** human-readable form for the UI: 24-hour, midnight end shown as 24:00, cross-midnight annotated */
export const windowLabel = (w: TimeWindow): string => {
  const p = parseWindow(w)
  if (p === null) return `${w.from}–${w.to}`
  if (p.cross) return w.to === '00:00' ? `${w.from}–24:00` : `${w.from}–次日 ${w.to}`
  return `${w.from}–${w.to}`
}

/** Shift a window by an offset in minutes and wrap it into [0, 24h). */
const shift = (min: number, offsetMin: number): number => ((min + offsetMin) % 1440 + 1440) % 1440

/** Convert a window between timezones (offsetMin = target − source, in minutes). */
export const shiftWindow = (w: TimeWindow, offsetMin: number): TimeWindow => {
  const p = parseWindow(w)
  if (p === null) return w
  const f = shift(p.fromMin, offsetMin)
  const t = shift(p.toMin, offsetMin)
  const pad = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  return { from: pad(f), to: pad(t) } // cross-midnight falls out naturally from f > t
}

/** Convert one UTC window into the viewer's local window (offsetMin = local − UTC). */
export const toLocalWindow = (w: TimeWindow, offsetMin: number): TimeWindow => shiftWindow(w, offsetMin)

/** Convert a local window back into UTC storage (offsetMin = local − UTC). */
export const toUtcWindow = (w: TimeWindow, offsetMin: number): TimeWindow => shiftWindow(w, -offsetMin)

/** The browser's IANA offset in minutes east of UTC. */
export const browserOffsetMinutes = (): number => -new Date().getTimezoneOffset()
