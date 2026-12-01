/**
 * An estimate of Oura's Symptom Radar, built from the nightly data the API exposes.
 *
 * Oura's own model is proprietary. What Oura has published: it compares several overnight
 * biometrics (skin temperature, respiratory rate, resting heart rate, HRV) with the member's
 * own recent baseline, looks at the combination and the trend rather than any single reading,
 * needs 7 of the last 14 nights, and reports "no signs", "minor signs" or "major signs".
 *
 * This module does the same in a transparent way:
 *   1. One main sleep per day (the longest real sleep of 3 h or more).
 *   2. For each night, a baseline from the nights 2..30 days before it. Last night's
 *      neighbour is left out so a sickness that starts over two nights isn't absorbed into
 *      its own baseline. Centre = median, spread = 1.4826 * MAD, with a floor so a very
 *      steady metric doesn't turn tiny wobbles into big deviations.
 *   3. A deviation (z) per signal, signed so that "more like illness" is positive:
 *      temperature up, respiratory rate up, resting HR up, HRV down (on a log scale).
 *   4. A night score: the weighted sum of how far each z goes past 1, capped per signal.
 *      Then a trend score that adds half of the previous night's score, because a shift
 *      that lasts two nights is a stronger sign than a single odd night.
 *   5. Levels from the trend score, requiring at least two signals to agree for "major".
 *
 * Thresholds were chosen by simulation (fat-tailed, autocorrelated noise around a personal
 * baseline) so that on normal nights "minor" shows up on about 1 night in 22 and "major" on
 * about 1 in 400, while a cold-like shift (+0.6 °C, +0.75 breaths/min, +4 bpm, -15% HRV) is
 * flagged within about two nights. They are not fitted to anyone's real sickness data. Alcohol, late meals, travel, hard training and the menstrual cycle move
 * the same signals, so this says the body is under strain, not why.
 */

type Rec = Record<string, unknown>

export type SignalName = 'temperature' | 'respiratory_rate' | 'resting_heart_rate' | 'hrv'
export type RadarLevel = 'no_signs' | 'minor_signs' | 'major_signs' | 'not_enough_data'

type SignalSpec = {
  /** Reads the nightly value from a sleep record. */
  read: (r: Rec) => number | undefined
  /** +1 when a higher value looks more like illness, -1 when lower does. */
  direction: 1 | -1
  /** Compare on a log scale (for HRV, where changes are proportional). */
  log?: boolean
  /** Smallest spread used, in the compared unit, so steady metrics don't over-flag. */
  minSpread: number
  weight: number
  unit: string
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const SIGNALS: Record<SignalName, SignalSpec> = {
  // Oura already reports skin temperature as a deviation from the member's baseline (°C).
  temperature: {
    read: (r) => num((r.readiness as Rec | null | undefined)?.temperature_deviation),
    direction: 1,
    minSpread: 0.15,
    weight: 1.0,
    unit: '°C vs Oura baseline'
  },
  respiratory_rate: { read: (r) => num(r.average_breath), direction: 1, minSpread: 0.3, weight: 1.0, unit: 'breaths/min' },
  resting_heart_rate: { read: (r) => num(r.lowest_heart_rate), direction: 1, minSpread: 1.5, weight: 0.8, unit: 'bpm' },
  hrv: { read: (r) => num(r.average_hrv), direction: -1, log: true, minSpread: 0.08, weight: 0.6, unit: 'ms' }
}

const SIGNAL_NAMES = Object.keys(SIGNALS) as SignalName[]

export const RADAR_CONFIG = {
  baselineDays: 30,
  /** The baseline for night D uses nights D-baselineDays .. D-baselineGap. */
  baselineGap: 2,
  minBaselineNights: 10,
  /** Oura shows a reading only with 7 of the last 14 nights. */
  recentWindow: 14,
  minRecentNights: 7,
  minSleepSeconds: 3 * 3600,
  /** z below this contributes nothing; it's within normal night-to-night noise. */
  deadZone: 1,
  /** Cap on each signal's z, so one wild reading can't produce "major" on its own. */
  zCap: 4,
  /** Share of the previous night's score carried into tonight's trend score. */
  carryOver: 0.5,
  /** A signal "agrees" when its z is at least this. */
  agreeZ: 1.5,
  minorScore: 2.5,
  majorScore: 4.5,
  majorMinAgreeing: 2
}

export type NightSignal = { value: number; baseline: number; z: number }

export type RadarNight = {
  day: string
  level: RadarLevel
  /** Trend score: tonight's score plus carry-over from the previous night. */
  score?: number
  /** Signals at least agreeZ away from baseline in the illness direction. */
  flagged?: SignalName[]
  /** Each signal's deviation from baseline, positive = more like illness. */
  z?: Partial<Record<SignalName, number>>
  /** Values and baselines; only on nights with signs and on the latest night, to keep results small. */
  signals?: Partial<Record<SignalName, NightSignal>>
  reason?: string
}

/**
 * The main sleep for each day: Oura's long_sleep if there is one (the longest, if several),
 * otherwise the longest 'sleep' period of at least 3 hours. Naps and rest periods are ignored.
 */
export function mainSleepByDay(records: Rec[]): Map<string, Rec> {
  const rank = (r: Rec) => {
    const total = num(r.total_sleep_duration) ?? 0
    if (r.type === 'long_sleep') return 1e9 + total
    if (r.type === 'sleep' && total >= RADAR_CONFIG.minSleepSeconds) return total
    return -1
  }
  const byDay = new Map<string, Rec>()
  for (const r of records) {
    const day = r.day as string | undefined
    if (!day || rank(r) < 0) continue
    const current = byDay.get(day)
    if (!current || rank(r) > rank(current)) byDay.set(day, r)
  }
  return byDay
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const dayOffset = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const round = (x: number, places = 2) => Math.round(x * 10 ** places) / 10 ** places

/** Per-signal deviation and the night's raw score, or undefined when there is no baseline. */
function scoreNight(day: string, nights: Map<string, Rec>) {
  const c = RADAR_CONFIG
  const tonight = nights.get(day)
  if (!tonight) return undefined
  const signals: Partial<Record<SignalName, NightSignal>> = {}
  let score = 0
  for (const name of SIGNAL_NAMES) {
    const spec = SIGNALS[name]
    const value = spec.read(tonight)
    if (value === undefined || (spec.log && value <= 0)) continue
    const history: number[] = []
    for (let back = c.baselineGap; back <= c.baselineDays; back++) {
      const past = nights.get(dayOffset(day, -back))
      const v = past ? spec.read(past) : undefined
      if (v !== undefined && (!spec.log || v > 0)) history.push(spec.log ? Math.log(v) : v)
    }
    if (history.length < c.minBaselineNights) continue
    const x = spec.log ? Math.log(value) : value
    const centre = median(history)
    const spread = Math.max(1.4826 * median(history.map((h) => Math.abs(h - centre))), spec.minSpread)
    const z = (spec.direction * (x - centre)) / spread
    signals[name] = { value: round(value), baseline: round(spec.log ? Math.exp(centre) : centre), z: round(z) }
    score += spec.weight * Math.max(0, Math.min(z, c.zCap) - c.deadZone)
  }
  if (Object.keys(signals).length < 2) return undefined
  return { signals, score }
}

/**
 * Estimate Symptom Radar for each day from start to end (inclusive). `records` are Oura
 * sleep documents covering at least baselineDays before start.
 */
export function symptomRadar(records: Rec[], start: string, end: string): RadarNight[] {
  const c = RADAR_CONFIG
  const nights = mainSleepByDay(records)
  const out: RadarNight[] = []
  for (let day = start; day <= end; day = dayOffset(day, 1)) {
    let recent = 0
    for (let back = 0; back < c.recentWindow; back++) if (nights.has(dayOffset(day, -back))) recent++
    if (!nights.has(day)) {
      out.push({ day, level: 'not_enough_data', reason: 'No main sleep recorded for this night' })
      continue
    }
    if (recent < c.minRecentNights) {
      out.push({ day, level: 'not_enough_data', reason: `Only ${recent} of the last ${c.recentWindow} nights recorded` })
      continue
    }
    const tonight = scoreNight(day, nights)
    if (!tonight) {
      out.push({ day, level: 'not_enough_data', reason: `Fewer than ${c.minBaselineNights} baseline nights` })
      continue
    }
    const previous = scoreNight(dayOffset(day, -1), nights)
    const score = tonight.score + c.carryOver * (previous?.score ?? 0)
    const flagged = SIGNAL_NAMES.filter((n) => (tonight.signals[n]?.z ?? 0) >= c.agreeZ)
    const level: RadarLevel =
      score >= c.majorScore && flagged.length >= c.majorMinAgreeing
        ? 'major_signs'
        : score >= c.minorScore
          ? 'minor_signs'
          : 'no_signs'
    const z = Object.fromEntries(Object.entries(tonight.signals).map(([n, sig]) => [n, sig.z]))
    const detailed = level !== 'no_signs' || day === end
    out.push({ day, level, score: round(score), flagged, z, ...(detailed ? { signals: tonight.signals } : {}) })
  }
  return out
}
