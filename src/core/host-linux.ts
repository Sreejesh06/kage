import { OS_PRESSURE } from './host.ts'

const PSI_WARN_AVG10 = 10
const PSI_CRITICAL_FULL_AVG10 = 10
const SECTOR_BYTES = 512

const kib = (text: string, key: string) => {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(text)
  return m ? Number(m[1]) * 1024 : undefined
}

export function meminfo(text: string): { availableBytes?: number; swapUsedBytes?: number; zswapBytes?: number } {
  const total = kib(text, 'SwapTotal'), free = kib(text, 'SwapFree')
  return {
    availableBytes: kib(text, 'MemAvailable'),
    swapUsedBytes: total !== undefined && free !== undefined ? total - free : undefined,
    zswapBytes: kib(text, 'Zswap'),
  }
}

export function psiLevel(text: string): number | undefined {
  const some = /^some avg10=([\d.]+)/m.exec(text), full = /^full avg10=([\d.]+)/m.exec(text)
  if (!some || !full) return undefined
  if (Number(full[1]) >= PSI_CRITICAL_FULL_AVG10) return OS_PRESSURE.critical
  return Number(some[1]) >= PSI_WARN_AVG10 ? OS_PRESSURE.warn : OS_PRESSURE.normal
}

export function swapBytes(vmstat: string, pageSize: number): { in: number; out: number } | undefined {
  const i = /^pswpin (\d+)$/m.exec(vmstat), o = /^pswpout (\d+)$/m.exec(vmstat)
  return i && o ? { in: Number(i[1]) * pageSize, out: Number(o[1]) * pageSize } : undefined
}

export function diskstatsBytes(text: string, disks: Set<string>): { read: number; write: number } | undefined {
  let read = 0, write = 0, seen = false
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 10 || !disks.has(f[2]!)) continue
    read += Number(f[5]) * SECTOR_BYTES
    write += Number(f[9]) * SECTOR_BYTES
    seen = true
  }
  return seen ? { read, write } : undefined
}
