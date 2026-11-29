export type Unit = 'bytes' | 'bytes/s' | 'percent of all logical CPUs' | 'count' | 'load' | 'level'
export type Metric = { value: number; unit: Unit; source: string; missing?: undefined; unsupported?: undefined } | { missing: string; unsupported?: true; source: string; value?: undefined; unit?: undefined }
export type Gauge = 'totalRam' | 'availableRam' | 'compressedRam' | 'osPressure' | 'swapUsed' | 'load1' | 'logicalCpus' | 'freeDisk'
export type Counter = 'swapIn' | 'swapOut' | 'diskRead' | 'diskWrite' | 'cpuBusy' | 'cpuAll'
type RateName = 'swapInRate' | 'swapOutRate' | 'diskReadRate' | 'diskWriteRate' | 'cpuBusy'
type MetricName = Gauge | RateName
export type ProcessIdentity = { pid: number; startedAt: string; residentBytes: number; footprint: Metric; command: string }
export type Probe = { name: string; ok: boolean; ms: number; error?: string }
export type Reading = {
  host: string
  boot: string | undefined
  wallMs: number
  monoMs: number
  dataVolume: string
  gauges: Partial<Record<Gauge, Metric>>
  counters: Partial<Record<Counter, { value: number; source: string }>>
  missing: Partial<Record<Gauge | Counter, string>>
  processes: ProcessIdentity[]
  probes: Probe[]
}
type PressureLevel = 'normal' | 'elevated' | 'critical' | 'unknown'
export type HostSnapshot = {
  schema: 1
  host: string
  boot: string | undefined
  sampledAt: string
  intervalMs: number
  dataVolume: string
  status: 'ok' | 'partial' | 'unavailable'
  pressure: { level: PressureLevel; because: string[] }
  metrics: Record<MetricName, Metric>
  processes: ProcessIdentity[]
  probes: Probe[]
  collectionMs: number
}

export const OS_PRESSURE = { normal: 0, warn: 1, critical: 2 } as const
const GAUGES: Gauge[] = ['totalRam', 'availableRam', 'compressedRam', 'osPressure', 'swapUsed', 'load1', 'logicalCpus', 'freeDisk']
const RATES: [RateName, Counter][] = [['swapInRate', 'swapIn'], ['swapOutRate', 'swapOut'], ['diskReadRate', 'diskRead'], ['diskWriteRate', 'diskWrite']]
const MiB = 1024 ** 2
const GiB = 1024 ** 3
const PAGING_ELEVATED = 1 * MiB
const CPU_ELEVATED = 90
const RAM_CRITICAL_SHARE = 0.05
const CLOCK_SLACK_MS = 2000

function gapProblem(prev: Reading | undefined, cur: Reading): string | undefined {
  if (!prev) return 'first sample: a rate needs two'
  if (!prev.boot || !cur.boot) return 'the boot is unknown, so a restart between samples cannot be ruled out'
  if (prev.boot !== cur.boot) return 'the machine restarted between samples'
  const dt = cur.monoMs - prev.monoMs
  if (dt <= 0) return 'no time passed between samples'
  if (Math.abs(cur.wallMs - prev.wallMs - dt) > Math.max(CLOCK_SLACK_MS, dt * 0.1)) return 'the machine slept or the clock moved between samples'
}

function delta(prev: Reading, cur: Reading, c: Counter): number | string {
  const a = prev.counters[c], b = cur.counters[c]
  if (!b) return cur.missing[c] ?? 'not read'
  if (!a) return prev.missing[c] ?? 'not read in the previous sample'
  return b.value < a.value ? 'counter reset between samples' : b.value - a.value
}

function rates(prev: Reading | undefined, cur: Reading): Record<RateName, Metric> {
  const gap = gapProblem(prev, cur)
  const source = (c: Counter) => cur.counters[c]?.source ?? prev?.counters[c]?.source ?? 'none'
  const out = {} as Record<RateName, Metric>
  for (const [name, c] of RATES) {
    const d = gap ?? delta(prev!, cur, c)
    out[name] = typeof d === 'string' ? { missing: d, source: source(c) } : { value: d / (cur.monoMs - prev!.monoMs) * 1000, unit: 'bytes/s', source: source(c) }
  }
  const busy = gap ?? delta(prev!, cur, 'cpuBusy'), all = gap ?? delta(prev!, cur, 'cpuAll')
  out.cpuBusy = typeof busy === 'string' ? { missing: busy, source: source('cpuBusy') }
    : typeof all === 'string' ? { missing: all, source: source('cpuAll') }
      : all === 0 ? { missing: 'no CPU time passed between samples', source: source('cpuAll') }
        : { value: busy / all * 100, unit: 'percent of all logical CPUs', source: source('cpuBusy') }
  return out
}

const val = (m: Metric) => m.value

export function pressure(m: Record<MetricName, Metric>): HostSnapshot['pressure'] {
  const os = val(m.osPressure), out = val(m.swapOutRate), inn = val(m.swapInRate), cpu = val(m.cpuBusy)
  const avail = val(m.availableRam), total = val(m.totalRam)
  const critical: string[] = [], elevated: string[] = []
  if (os === OS_PRESSURE.critical) critical.push('the OS reports critical memory pressure')
  if (avail !== undefined && total && avail / total < RAM_CRITICAL_SHARE && out !== undefined && out > 0) critical.push(`only ${Math.round(avail / total * 100)}% of RAM is free and the OS is swapping out`)
  if (critical.length) return { level: 'critical', because: critical }
  if (os === OS_PRESSURE.warn) elevated.push('the OS reports memory pressure')
  if (avail !== undefined && total && avail / total < RAM_CRITICAL_SHARE) elevated.push(`only ${Math.round(avail / total * 100)}% of RAM is free`)
  const paging = (inn ?? 0) + (out ?? 0)
  if (paging > PAGING_ELEVATED) elevated.push(`paging ${(paging / MiB).toFixed(1)} MiB/s`)
  if (cpu !== undefined && cpu >= CPU_ELEVATED) elevated.push(`CPU ${Math.round(cpu)}% busy`)
  if (elevated.length) return { level: 'elevated', because: elevated }
  if (os === undefined && inn === undefined && out === undefined) return { level: 'unknown', because: ['no OS pressure reading and no paging rate yet'] }
  return { level: 'normal', because: [] }
}

function status(metrics: Record<MetricName, Metric>): HostSnapshot['status'] {
  const all = Object.values(metrics)
  if (!all.some(m => m.value !== undefined)) return 'unavailable'
  return all.every(m => m.value !== undefined || m.unsupported) ? 'ok' : 'partial'
}

export function hostSnapshot(prev: Reading | undefined, cur: Reading, collectionMs: number): HostSnapshot {
  const gauges = Object.fromEntries(GAUGES.map(g => [g, cur.gauges[g] ?? { missing: cur.missing[g] ?? 'not read', source: 'none' }])) as Record<Gauge, Metric>
  const metrics = { ...gauges, ...rates(prev, cur) }
  const sameBoot = prev && !gapProblem(prev, cur)
  return {
    schema: 1, host: cur.host, boot: cur.boot, sampledAt: new Date(cur.wallMs).toISOString(),
    intervalMs: sameBoot ? cur.monoMs - prev.monoMs : 0, dataVolume: cur.dataVolume,
    status: status(metrics), pressure: pressure(metrics), metrics,
    processes: cur.processes, probes: cur.probes, collectionMs,
  }
}

export const formatBytes = (n: number): string => n >= GiB ? `${(n / GiB).toFixed(1)} GiB` : `${Math.round(n / MiB)} MiB`

export function processLines(processes: ProcessIdentity[], limit = 5): string[] {
  const rows = processes.slice(0, limit)
  if (!rows.length) return []
  if (!rows.some(p => p.footprint.value !== undefined)) {
    return [
      '  Most resident memory',
      '   RESIDENT      PID  COMMAND',
      ...rows.map(p => `  ${formatBytes(p.residentBytes).padStart(9)}  ${String(p.pid).padStart(7)}  ${p.command.slice(0, 80)}`),
    ]
  }
  return [
    '  Most physical footprint',
    '  FOOTPRINT   RESIDENT      PID  COMMAND',
    ...rows.map(p => {
      const foot = p.footprint.value === undefined ? 'n/a' : formatBytes(p.footprint.value)
      return `  ${foot.padStart(9)}  ${formatBytes(p.residentBytes).padStart(9)}  ${String(p.pid).padStart(7)}  ${p.command.slice(0, 80)}`
    }),
  ]
}
