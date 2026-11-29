import { OS_PRESSURE } from './host.ts'

const UNIT: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
const KERN_PRESSURE: Record<string, number> = { '1': OS_PRESSURE.normal, '2': OS_PRESSURE.warn, '4': OS_PRESSURE.critical }

const pages = (text: string, label: string) => {
  const m = new RegExp(`^"?${label}"?:\\s+(\\d+)\\.?$`, 'm').exec(text)
  return m ? Number(m[1]) : undefined
}

export function vmStat(text: string): { availableBytes: number; compressedBytes: number; swapInBytes: number; swapOutBytes: number } | undefined {
  const size = /page size of (\d+) bytes/.exec(text)
  const free = pages(text, 'Pages free'), inactive = pages(text, 'Pages inactive'), spec = pages(text, 'Pages speculative')
  const compressor = pages(text, 'Pages occupied by compressor')
  const ins = pages(text, 'Swapins'), outs = pages(text, 'Swapouts')
  if (!size || [free, inactive, spec, compressor, ins, outs].some(n => n === undefined)) return undefined
  const page = Number(size[1])
  return { availableBytes: (free! + inactive! + spec!) * page, compressedBytes: compressor! * page, swapInBytes: ins! * page, swapOutBytes: outs! * page }
}

export function swapUsage(text: string): number | undefined {
  const m = /used = (\d+(?:\.\d+)?)([BKMGT])/.exec(text)
  return m ? Math.round(Number(m[1]) * UNIT[m[2]!]!) : undefined
}

export const macPressure = (text: string): number | undefined => KERN_PRESSURE[text.trim()]

export function ioregBytes(text: string): { read: number; write: number } | undefined {
  const sum = (key: string) => [...text.matchAll(new RegExp(`"Bytes \\(${key}\\)"=(\\d+)`, 'g'))].reduce((n, m) => n + Number(m[1]), 0)
  return /"Bytes \((Read|Write)\)"=/.test(text) ? { read: sum('Read'), write: sum('Write') } : undefined
}

export const kernBoot = (text: string): string | undefined => /sec = (\d+)/.exec(text)?.[1]

export function topFootprints(text: string): Map<number, number> | undefined {
  const lines = text.split('\n')
  const header = lines.findIndex(l => /^\s*PID\s+MEM\s*$/.test(l))
  if (header < 0) return undefined
  const out = new Map<number, number>()
  for (const line of lines.slice(header + 1)) {
    const m = /^\s*(\d+)[-+*]?\s+(\d+(?:\.\d+)?)([BKMGT])[-+*]?\s*$/.exec(line)
    if (m) out.set(Number(m[1]), Math.round(Number(m[2]) * UNIT[m[3]!]!))
  }
  return out.size ? out : undefined
}
