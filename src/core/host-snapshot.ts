import type { PsRow } from './host-parsers.ts'

export const HOST_SNAPSHOT_VERSION = 1 as const

export type ProbeFailure = 'timeout' | 'permission_denied' | 'missing_tool' | 'malformed' | 'unsupported' | 'probe_failed'
type ProbeStatus = 'ok' | ProbeFailure
export type MetricUnavailableReason = ProbeFailure | 'first_sample' | 'boot_changed' | 'counter_reset' | 'clock_skew_or_sleep' | 'process_exited'

type Metric<T, U extends string = string> =
  | { ok: true; value: T; unit: U; source: string; sampledAt: number; intervalMs: number | null }
  | { ok: false; unit: U; source: string; sampledAt: number; intervalMs: number | null; reason: MetricUnavailableReason }

type ProcessIdentity = { pid: number; startTime: string }

type HostProcess = {
  id: ProcessIdentity; ppid: number; uid: number; name: string; ageSec: number
  cpuPercent: number; cpuNormalization: 'single_core_100'
  residentBytes?: number; residentMissingReason?: MetricUnavailableReason
  footprintBytes?: number; footprintMissingReason?: MetricUnavailableReason
  cwdGone?: boolean
}

export type ProbeOutcome = { probe: string; source: string; status: ProbeStatus; durationMs: number; detail?: string }

type HostMetrics = {
  ramTotal: Metric<number, 'bytes'>
  ramAvailable: Metric<number, 'bytes'>
  ramCompressed: Metric<number, 'bytes'>
  memoryPressure: Metric<'normal' | 'warn' | 'critical', 'state'>
  swapUsed: Metric<number, 'bytes'>
  swapInRate: Metric<number, 'bytes_per_sec'>
  swapOutRate: Metric<number, 'bytes_per_sec'>
  cpuBusy: Metric<number, 'percent_host'>
  loadAvg1m: Metric<number, 'threads'>
  logicalCpus: Metric<number, 'cores'>
  diskReadRate: Metric<number, 'bytes_per_sec'>
  diskWriteRate: Metric<number, 'bytes_per_sec'>
  diskThroughputRate: Metric<number, 'bytes_per_sec'>
  dataVolumeFree: Metric<number, 'bytes'>
  dataVolumeTotal: Metric<number, 'bytes'>
}

type PressureState = 'healthy' | 'pressured' | 'critical' | 'partial' | 'unavailable'
type HostPressureSummary = { state: PressureState; reasons: string[]; missing: string[] }

export type HostSnapshot = {
  schemaVersion: typeof HOST_SNAPSHOT_VERSION
  host: { hostname: string; platform: string; arch: string }
  bootId: string | null; sampledAt: number; intervalMs: number | null; durationMs: number; stale: boolean
  status: 'ok' | 'partial' | 'unavailable'
  pressure: HostPressureSummary; metrics: HostMetrics; processes: HostProcess[]; probes: ProbeOutcome[]
}

export type CounterSample = {
  bootId: string | null; sampledAt: number; monoMs: number
  swapInBytes?: number; swapOutBytes?: number; swapReason?: MetricUnavailableReason
  diskReadBytes?: number; diskWriteBytes?: number; diskReason?: MetricUnavailableReason
  cpuBusyTicks?: number; cpuTotalTicks?: number; cpuReason?: MetricUnavailableReason
}

type InstantField<T> = { value?: T; reason?: MetricUnavailableReason }

export type SnapshotInput = {
  host: { hostname: string; platform: string; arch: string }
  bootId: string | null; sampledAt: number; durationMs: number; maxRateGapMs?: number
  prev?: CounterSample; curr: CounterSample
  sources: { ramTotal: string; ramAvailable: string; ramCompressed: string; memoryPressure: string; swap: string; cpu: string; load: string; cores: string; disk: string; volume: string }
  instant: {
    ramTotal?: InstantField<number>; ramAvailable?: InstantField<number>; ramCompressed?: InstantField<number>
    memoryPressure?: InstantField<'normal' | 'warn' | 'critical'>; swapUsed?: InstantField<number>
    loadAvg1m?: InstantField<number>; logicalCpus?: InstantField<number>
    dataVolumeFree?: InstantField<number>; dataVolumeTotal?: InstantField<number>
  }
  psRows: PsRow[]; footprints?: Map<number, number>; footprintReason?: MetricUnavailableReason; cwdsGone?: Set<number>; probes: ProbeOutcome[]
}

function instantMetric<T, U extends string>(f: InstantField<T> | undefined, unit: U, source: string, sampledAt: number): Metric<T, U> {
  if (f?.value !== undefined && (typeof f.value !== 'number' || Number.isFinite(f.value))) {
    return { ok: true, value: f.value, unit, source, sampledAt, intervalMs: null }
  }
  return { ok: false, unit, source, sampledAt, intervalMs: null, reason: f?.reason ?? 'probe_failed' }
}

function windowCheck(prev: CounterSample | undefined, curr: CounterSample, maxGapMs: number): { ok: true; monoMs: number } | { ok: false; reason: MetricUnavailableReason } {
  if (!prev) return { ok: false, reason: 'first_sample' }
  if (!prev.bootId || !curr.bootId || prev.bootId !== curr.bootId) return { ok: false, reason: 'boot_changed' }
  const monoMs = curr.monoMs - prev.monoMs, wallMs = curr.sampledAt - prev.sampledAt
  if (!(monoMs >= 1) || !(wallMs >= 1) || monoMs > maxGapMs) return { ok: false, reason: 'clock_skew_or_sleep' }
  if (Math.abs(wallMs - monoMs) > Math.max(2000, monoMs * 0.25)) return { ok: false, reason: 'clock_skew_or_sleep' }
  return { ok: true, monoMs }
}

function byteRate(prev: CounterSample | undefined, curr: CounterSample, pick: (c: CounterSample) => number | undefined, pickReason: (c: CounterSample) => MetricUnavailableReason | undefined, source: string, maxGapMs: number): Metric<number, 'bytes_per_sec'> {
  const cVal = pick(curr)
  if (cVal === undefined) return { ok: false, unit: 'bytes_per_sec', source, sampledAt: curr.sampledAt, intervalMs: null, reason: pickReason(curr) ?? 'probe_failed' }
  const w = windowCheck(prev, curr, maxGapMs)
  if (!w.ok) return { ok: false, unit: 'bytes_per_sec', source, sampledAt: curr.sampledAt, intervalMs: null, reason: w.reason }
  const pVal = pick(prev!)
  if (pVal === undefined) return { ok: false, unit: 'bytes_per_sec', source, sampledAt: curr.sampledAt, intervalMs: null, reason: pickReason(prev!) ?? 'probe_failed' }
  if (cVal < pVal) return { ok: false, unit: 'bytes_per_sec', source, sampledAt: curr.sampledAt, intervalMs: null, reason: 'counter_reset' }
  return { ok: true, value: ((cVal - pVal) * 1000) / w.monoMs, unit: 'bytes_per_sec', source, sampledAt: curr.sampledAt, intervalMs: Math.round(w.monoMs) }
}

function sumRates(a: Metric<number, 'bytes_per_sec'>, b: Metric<number, 'bytes_per_sec'>, source: string, sampledAt: number): Metric<number, 'bytes_per_sec'> {
  if (!a.ok) return { ok: false, unit: 'bytes_per_sec', source, sampledAt, intervalMs: null, reason: a.reason }
  if (!b.ok) return { ok: false, unit: 'bytes_per_sec', source, sampledAt, intervalMs: null, reason: b.reason }
  return { ok: true, value: a.value + b.value, unit: 'bytes_per_sec', source, sampledAt, intervalMs: a.intervalMs }
}

function cpuRate(prev: CounterSample | undefined, curr: CounterSample, source: string, maxGapMs: number): Metric<number, 'percent_host'> {
  if (curr.cpuBusyTicks === undefined || curr.cpuTotalTicks === undefined) {
    return { ok: false, unit: 'percent_host', source, sampledAt: curr.sampledAt, intervalMs: null, reason: curr.cpuReason ?? 'probe_failed' }
  }
  const w = windowCheck(prev, curr, maxGapMs)
  if (!w.ok) return { ok: false, unit: 'percent_host', source, sampledAt: curr.sampledAt, intervalMs: null, reason: w.reason }
  if (prev!.cpuBusyTicks === undefined || prev!.cpuTotalTicks === undefined) {
    return { ok: false, unit: 'percent_host', source, sampledAt: curr.sampledAt, intervalMs: null, reason: prev!.cpuReason ?? 'probe_failed' }
  }
  const dBusy = curr.cpuBusyTicks - prev!.cpuBusyTicks, dTotal = curr.cpuTotalTicks - prev!.cpuTotalTicks
  if (dBusy < 0 || dTotal <= 0) return { ok: false, unit: 'percent_host', source, sampledAt: curr.sampledAt, intervalMs: null, reason: 'counter_reset' }
  const pct = Math.min(100, Math.max(0, (dBusy / dTotal) * 100))
  return { ok: true, value: Math.round(pct * 100) / 100, unit: 'percent_host', source, sampledAt: curr.sampledAt, intervalMs: Math.round(w.monoMs) }
}

function classifyPressure(m: HostMetrics): { status: 'ok' | 'partial' | 'unavailable'; pressure: HostPressureSummary } {
  const entries = Object.entries(m) as [keyof HostMetrics, Metric<unknown>][]
  const okCount = entries.filter(([, v]) => v.ok).length
  const missing = entries.filter(([, v]) => !v.ok && v.reason !== 'unsupported').map(([k]) => k)
  const status: 'ok' | 'partial' | 'unavailable' = okCount === 0 ? 'unavailable' : missing.length > 0 ? 'partial' : 'ok'
  if (status === 'unavailable') return { status, pressure: { state: 'unavailable', reasons: [], missing } }

  const critical: string[] = [], pressured: string[] = []
  if (m.memoryPressure.ok && m.memoryPressure.value === 'critical') critical.push('os_memory_pressure_critical')
  else if (m.memoryPressure.ok && m.memoryPressure.value === 'warn') pressured.push('os_memory_pressure_warn')

  const ramRatio = m.ramTotal.ok && m.ramAvailable.ok && m.ramTotal.value > 0 ? m.ramAvailable.value / m.ramTotal.value : undefined
  if (ramRatio !== undefined && ramRatio < 0.03) critical.push('ram_exhausted')
  else if (ramRatio !== undefined && ramRatio < 0.08) pressured.push('ram_low')

  const swapOut = m.swapOutRate.ok ? m.swapOutRate.value : 0
  const swapTotalRate = (m.swapInRate.ok ? m.swapInRate.value : 0) + swapOut
  if (swapOut >= 20 * 1024 * 1024 || swapTotalRate >= 32 * 1024 * 1024) critical.push('active_swap_paging')
  else if (swapTotalRate >= 4 * 1024 * 1024) pressured.push('active_swap_paging')

  if (m.cpuBusy.ok && m.cpuBusy.value >= 95) critical.push('cpu_saturated')
  else if (m.cpuBusy.ok && m.cpuBusy.value >= 85) pressured.push('cpu_high')
  if (m.diskThroughputRate.ok && m.diskThroughputRate.value >= 500 * 1024 * 1024) pressured.push('disk_heavy_io')

  if (m.dataVolumeFree.ok) {
    const lowBar = m.dataVolumeTotal.ok ? Math.max(10 * 1024 ** 3, m.dataVolumeTotal.value * 0.05) : 10 * 1024 ** 3
    if (m.dataVolumeFree.value < 2 * 1024 ** 3) critical.push('data_volume_critical')
    else if (m.dataVolumeFree.value < lowBar) pressured.push('data_volume_low')
  }

  const reasons = [...new Set([...critical, ...pressured])]
  const state: PressureState = critical.length > 0 ? 'critical' : pressured.length > 0 ? 'pressured' : missing.length > 0 ? 'partial' : 'healthy'
  return { status, pressure: { state, reasons, missing } }
}

export function attachProcessFootprints(rows: PsRow[], footprints?: Map<number, number>, footprintReason?: MetricUnavailableReason, cwdsGone?: Set<number>): HostProcess[] {
  return rows.map(r => {
    const fp = footprints?.get(r.pid)
    return {
      id: { pid: r.pid, startTime: r.startTime }, ppid: r.ppid, uid: r.uid, name: r.name, ageSec: r.ageSec,
      cpuPercent: r.cpuPercent, cpuNormalization: 'single_core_100' as const,
      ...(r.residentBytes !== undefined ? { residentBytes: r.residentBytes } : { residentMissingReason: r.residentMissingReason ?? 'probe_failed' }),
      ...(fp !== undefined ? { footprintBytes: fp } : { footprintMissingReason: footprintReason ?? (footprints ? 'process_exited' : 'unsupported') }),
      ...(cwdsGone?.has(r.pid) && { cwdGone: true }),
    }
  })
}

export function buildHostSnapshot(input: SnapshotInput): HostSnapshot {
  const maxGap = input.maxRateGapMs ?? 5 * 60_000
  const { prev, curr, sampledAt, sources, instant } = input
  const swapInRate = byteRate(prev, curr, c => c.swapInBytes, c => c.swapReason, sources.swap, maxGap)
  const swapOutRate = byteRate(prev, curr, c => c.swapOutBytes, c => c.swapReason, sources.swap, maxGap)
  const diskReadRate = byteRate(prev, curr, c => c.diskReadBytes, c => c.diskReason, sources.disk, maxGap)
  const diskWriteRate = byteRate(prev, curr, c => c.diskWriteBytes, c => c.diskReason, sources.disk, maxGap)
  const diskThroughputRate = sumRates(diskReadRate, diskWriteRate, sources.disk, sampledAt)
  const cpuBusy = cpuRate(prev, curr, sources.cpu, maxGap)
  const w = windowCheck(prev, curr, maxGap)
  const metrics: HostMetrics = {
    ramTotal: instantMetric(instant.ramTotal, 'bytes', sources.ramTotal, sampledAt),
    ramAvailable: instantMetric(instant.ramAvailable, 'bytes', sources.ramAvailable, sampledAt),
    ramCompressed: instantMetric(instant.ramCompressed, 'bytes', sources.ramCompressed, sampledAt),
    memoryPressure: instantMetric(instant.memoryPressure, 'state', sources.memoryPressure, sampledAt),
    swapUsed: instantMetric(instant.swapUsed, 'bytes', sources.swap, sampledAt),
    swapInRate, swapOutRate, cpuBusy,
    loadAvg1m: instantMetric(instant.loadAvg1m, 'threads', sources.load, sampledAt),
    logicalCpus: instantMetric(instant.logicalCpus, 'cores', sources.cores, sampledAt),
    diskReadRate, diskWriteRate, diskThroughputRate,
    dataVolumeFree: instantMetric(instant.dataVolumeFree, 'bytes', sources.volume, sampledAt),
    dataVolumeTotal: instantMetric(instant.dataVolumeTotal, 'bytes', sources.volume, sampledAt),
  }
  const { status, pressure } = classifyPressure(metrics)
  return {
    schemaVersion: HOST_SNAPSHOT_VERSION, host: input.host, bootId: input.bootId, sampledAt,
    intervalMs: w.ok ? Math.round(w.monoMs) : null, durationMs: Math.max(0, Math.round(input.durationMs)),
    stale: false, status, pressure, metrics,
    processes: attachProcessFootprints(input.psRows, input.footprints, input.footprintReason, input.cwdsGone),
    probes: input.probes,
  }
}

export function unsupportedSnapshot(host: { hostname: string; platform: string; arch: string }, sampledAt: number, monoMs: number): HostSnapshot {
  const none = { reason: 'unsupported' as const }
  return buildHostSnapshot({
    host, bootId: null, sampledAt, durationMs: 0,
    curr: { bootId: null, sampledAt, monoMs, swapReason: 'unsupported', diskReason: 'unsupported', cpuReason: 'unsupported' },
    sources: { ramTotal: 'none', ramAvailable: 'none', ramCompressed: 'none', memoryPressure: 'none', swap: 'none', cpu: 'none', load: 'none', cores: 'none', disk: 'none', volume: 'none' },
    instant: { ramTotal: none, ramAvailable: none, ramCompressed: none, memoryPressure: none, swapUsed: none, loadAvg1m: none, logicalCpus: none, dataVolumeFree: none, dataVolumeTotal: none },
    psRows: [], footprintReason: 'unsupported',
    probes: [{ probe: 'platform', source: host.platform, status: 'unsupported', durationMs: 0 }],
  })
}

export function markSnapshotStale(snapshot: HostSnapshot, now: number, staleAfterMs: number): HostSnapshot {
  const stale = !(now - snapshot.sampledAt <= staleAfterMs)
  return stale === snapshot.stale ? snapshot : { ...snapshot, stale }
}
