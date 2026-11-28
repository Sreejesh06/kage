import { elapsedSeconds } from './leftovers.ts'
import type { MetricUnavailableReason } from './host-snapshot.ts'

export type PsRow = {
  pid: number
  ppid: number
  uid: number
  cpuPercent: number
  residentBytes?: number
  residentMissingReason?: MetricUnavailableReason
  ageSec: number
  startTime: string
  name: string
}

const UNIT_BYTES: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
const WHOLE_DISK = /^(?:nvme\d+n\d+|sd[a-z]+|vd[a-z]+|xvd[a-z]+|mmcblk\d+)$/
const MACOS_APP_BIN = '/Contents/MacOS/'

export function parseByteSize(raw: string): number | undefined {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([BKMGT])?[+-]?$/i)
  if (!m) return undefined
  const n = Number(m[1]), mult = UNIT_BYTES[(m[2] ?? 'B').toUpperCase()]
  return Number.isFinite(n) && n >= 0 && mult ? Math.round(n * mult) : undefined
}

export function parseVmStat(text: string) {
  const head = text.match(/page size of (\d+) bytes/i)
  const pageSize = head ? Number(head[1]) : 0
  if (!(pageSize > 0)) return undefined
  const pages = new Map<string, number>()
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*"?([^":]+)"?:\s+(\d+)\.?/)
    if (m) pages.set(m[1]!.trim(), Number(m[2]))
  }
  const free = pages.get('Pages free'), active = pages.get('Pages active'), wired = pages.get('Pages wired down')
  if (free === undefined || active === undefined || wired === undefined) return undefined
  const speculative = pages.get('Pages speculative') ?? 0
  const purgeable = pages.get('Pages purgeable') ?? 0
  const fileBacked = pages.get('File-backed pages')
  const inactive = pages.get('Pages inactive') ?? 0
  const availPages = free + speculative + purgeable + (fileBacked ?? inactive)
  const compressed = pages.get('Pages occupied by compressor')
  const swapIn = pages.get('Swapins'), swapOut = pages.get('Swapouts')
  const pageIn = pages.get('Pageins'), pageOut = pages.get('Pageouts')
  return {
    pageSize,
    availableBytes: availPages * pageSize,
    ...(compressed !== undefined && { compressedBytes: compressed * pageSize }),
    ...(swapIn !== undefined && { swapInBytes: swapIn * pageSize }),
    ...(swapOut !== undefined && { swapOutBytes: swapOut * pageSize }),
    ...(pageIn !== undefined && { pageInBytes: pageIn * pageSize }),
    ...(pageOut !== undefined && { pageOutBytes: pageOut * pageSize }),
  }
}

export function parseDarwinSysctl(text: string) {
  const boot = text.match(/kern\.boottime:\s*\{\s*sec\s*=\s*(\d+)/)
  const mem = text.match(/hw\.memsize:\s*(\d+)/)
  const cpus = text.match(/hw\.logicalcpu:\s*(\d+)/)
  const load = text.match(/vm\.loadavg:\s*\{?\s*(\d+(?:\.\d+)?)/)
  const swap = text.match(/vm\.swapusage:[^\n]*\bused\s*=\s*([\d.]+[BKMGT]?)/i)
  const level = text.match(/kern\.memorystatus_vm_pressure_level:\s*(\d+)/)
  if (!boot && !mem && !cpus && !load && !swap && !level) return undefined
  const code = level ? Number(level[1]) : undefined
  const memoryPressure: 'normal' | 'warn' | 'critical' | undefined =
    code === 1 ? 'normal' : code === 2 ? 'warn' : code === 4 ? 'critical' : undefined
  const swapUsedBytes = swap ? parseByteSize(swap[1]!) : undefined
  return {
    ...(boot && { bootId: `darwin:${boot[1]}` }),
    ...(mem && { ramTotalBytes: Number(mem[1]) }),
    ...(cpus && { logicalCpus: Number(cpus[1]) }),
    ...(load && Number.isFinite(Number(load[1])) && { loadAvg1m: Number(load[1]) }),
    ...(swapUsedBytes !== undefined && { swapUsedBytes }),
    ...(memoryPressure && { memoryPressure }),
  }
}

export function parseIoregDisk(text: string) {
  let readBytes = 0, writeBytes = 0, seen = 0
  for (const m of text.matchAll(/"Statistics"\s*=\s*\{([^}]*)\}/g)) {
    const body = m[1]!
    const r = body.match(/"Bytes \(Read\)"=(\d+)/), w = body.match(/"Bytes \(Write\)"=(\d+)/)
    if (!r && !w) continue
    readBytes += r ? Number(r[1]) : 0
    writeBytes += w ? Number(w[1]) : 0
    seen += 1
  }
  return seen > 0 ? { readBytes, writeBytes } : undefined
}

export function parseTopFootprints(text: string): Map<number, number> | undefined {
  const lines = text.split('\n')
  const start = lines.findIndex(l => /^\s*PID\s+MEM\b/i.test(l))
  if (start < 0) return undefined
  const out = new Map<number, number>()
  for (const line of lines.slice(start + 1)) {
    const m = line.trim().match(/^(\d+)\s+([\d.]+[BKMGT]?[+-]?)$/i)
    const bytes = m ? parseByteSize(m[2]!) : undefined
    if (m && bytes !== undefined) out.set(Number(m[1]), bytes)
  }
  return out
}

export function parseProcMeminfo(text: string) {
  const kb = new Map<string, number>()
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Za-z_()]+):\s+(\d+)\s*kB\b/i)
    if (m) kb.set(m[1]!, Number(m[2]))
  }
  const total = kb.get('MemTotal')
  if (!total || !(total > 0)) return undefined
  const avail = kb.get('MemAvailable')
  const swapTotal = kb.get('SwapTotal'), swapFree = kb.get('SwapFree')
  const swapUsed = swapTotal !== undefined && swapFree !== undefined && swapTotal >= swapFree ? (swapTotal - swapFree) * 1024 : undefined
  return {
    ramTotalBytes: total * 1024,
    ...(avail !== undefined && { ramAvailableBytes: avail * 1024 }),
    ...(swapUsed !== undefined && { swapUsedBytes: swapUsed }),
  }
}

export function parseProcVmstat(text: string, pageSize = 4096) {
  let swapIn: number | undefined, swapOut: number | undefined
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(pswpin|pswpout)\s+(\d+)$/)
    if (m?.[1] === 'pswpin') swapIn = Number(m[2]) * pageSize
    if (m?.[1] === 'pswpout') swapOut = Number(m[2]) * pageSize
  }
  return swapIn !== undefined && swapOut !== undefined ? { swapInBytes: swapIn, swapOutBytes: swapOut } : undefined
}

export function parseProcStat(text: string) {
  const cpu = text.match(/^cpu\s+([0-9 ]+)/m)
  if (!cpu) return undefined
  const cols = cpu[1]!.trim().split(/\s+/).map(Number)
  if (cols.length < 4 || cols.some(n => !Number.isFinite(n))) return undefined
  const idleAll = (cols[3] ?? 0) + (cols[4] ?? 0)
  const totalTicks = cols.slice(0, 8).reduce((a, b) => a + b, 0)
  const btime = text.match(/^btime\s+(\d+)/m)
  return {
    ...(btime && { bootId: `linux:${btime[1]}` }),
    cpuBusyTicks: Math.max(0, totalTicks - idleAll),
    cpuTotalTicks: totalTicks,
  }
}

export function parseProcLoadavg(text: string): number | undefined {
  const m = text.trim().match(/^(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?/)
  const v = m ? Number(m[1]) : NaN
  return Number.isFinite(v) ? v : undefined
}

export function parseProcPressure(text: string): 'normal' | 'warn' | 'critical' | undefined {
  const some = text.match(/^some\s+avg10=(\d+(?:\.\d+)?)/m)
  const full = text.match(/^full\s+avg10=(\d+(?:\.\d+)?)/m)
  if (!some && !full) return undefined
  const s = some ? Number(some[1]) : 0, f = full ? Number(full[1]) : 0
  if (!Number.isFinite(s) || !Number.isFinite(f)) return undefined
  return f >= 5 || s >= 25 ? 'critical' : f >= 1 || s >= 5 ? 'warn' : 'normal'
}

export function parseProcDiskstats(text: string) {
  let readBytes = 0, writeBytes = 0, seen = 0
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/), dev = parts[2]
    if (!dev || !WHOLE_DISK.test(dev) || parts.length < 10) continue
    const rSec = Number(parts[5]), wSec = Number(parts[9])
    if (!Number.isFinite(rSec) || !Number.isFinite(wSec)) continue
    readBytes += rSec * 512
    writeBytes += wSec * 512
    seen += 1
  }
  return seen > 0 ? { readBytes, writeBytes } : undefined
}

export function parseDfVolume(text: string, wantMount?: string) {
  for (const line of text.split('\n').slice(1)) {
    const m = line.trim().match(/^\S+\s+(\d+)\s+\d+\s+(\d+)\s+\S+\s+(.+)$/)
    if (!m) continue
    const mount = m[3]!.trim()
    if (wantMount && mount !== wantMount) continue
    return { totalBytes: Number(m[1]) * 1024, freeBytes: Number(m[2]) * 1024, mount }
  }
  return undefined
}

const KERNEL_SLASH_NAME = /^(?:kworker|ksoftirqd|migration|cpuhp|irq|watchdog|idle_inject|uhid|card\d+|psimon|zswap|khugepaged|oom_reaper|jbd2|scsi_)\/[A-Za-z0-9:._-]+$/

export function sanitizeProcessName(raw: string): string {
  let s = raw.trim()
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*(?:\s+|$)/.test(s)) s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*(?:\s+|$)/, '')
  if (!s || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) return 'unknown'
  s = s.split(/\s+(?:--|-[A-Za-z0-9]\b|[A-Za-z_][A-Za-z0-9_]*=|https?:\/\/)/)[0]!.trim()
  if (s.startsWith('[') && s.includes(']')) {
    const inner = s.slice(1, s.indexOf(']'))
    if (inner.includes('=') || inner.includes('@') || inner.includes('://')) return 'unknown'
    const clean = inner.replace(/[^A-Za-z0-9._+():/ -]/g, '').trim().slice(0, 62)
    return clean ? `[${clean}]` : 'unknown'
  }
  const appAt = s.lastIndexOf(MACOS_APP_BIN)
  const tok = appAt >= 0 ? s.slice(appAt + MACOS_APP_BIN.length).split('/')[0] ?? '' : s.split(/\s+/)[0] ?? ''
  if (!tok || tok.includes('=') || tok.includes('@') || tok.includes('://')) return 'unknown'
  if (KERNEL_SLASH_NAME.test(tok)) return tok.slice(0, 64)
  const base = (tok.split('/').pop() ?? '').replace(/:+$/, '').replace(/[^A-Za-z0-9._+() -]/g, '').trim().slice(0, 64)
  return base || 'unknown'
}

export function parsePsInventory(text: string): PsRow[] {
  const rows: PsRow[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(-?\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/)
    if (!m) continue
    const rssKb = Number(m[5]), cpu = Number(m[4])
    rows.push({
      pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]),
      cpuPercent: Number.isFinite(cpu) ? cpu : 0,
      ...(Number.isFinite(rssKb) && rssKb >= 0 ? { residentBytes: rssKb * 1024 } : { residentMissingReason: 'malformed' as const }),
      ageSec: elapsedSeconds(m[6]!),
      startTime: m[7]!.replace(/\s+/g, ' '),
      name: sanitizeProcessName(m[8]!),
    })
  }
  return rows
}

export function parseUserPsRows(text: string, isCwdGone: (pid: number) => boolean) {
  return text.split('\n').flatMap(l => {
    const m = l.trim().match(/^(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/)
    if (!m) return []
    const pid = Number(m[1])
    return [{ pid, cpu: Number(m[2]), ageSec: elapsedSeconds(m[3]!), cwdGone: isCwdGone(pid), command: m[4]! }]
  })
}
