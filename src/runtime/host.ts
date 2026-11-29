import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, readlink, stat, statfs } from 'node:fs/promises'
import { cpus, homedir, hostname, loadavg, totalmem, userInfo } from 'node:os'
import { promisify } from 'node:util'
import { hostSnapshot, type Counter, type Gauge, type HostSnapshot, type Metric, type ProcessIdentity, type Probe, type Reading } from '../core/host.ts'
import { diskstatsBytes, meminfo, psiLevel, swapBytes } from '../core/host-linux.ts'
import { ioregBytes, kernBoot, macPressure, swapUsage, topFootprints, vmStat } from '../core/host-mac.ts'
import { cwdsFromLsof, procsFromPs, type Proc } from '../core/leftovers.ts'

const PROBE_TIMEOUT_MS = 4000
const USER_PROC_TIMEOUT_MS = 10_000
const OUTPUT_LIMIT = 8 << 20
const TOP_PROCESSES = 20
const MAC_DATA_VOLUME = '/System/Volumes/Data'

const CHILD_ENV = Object.fromEntries(Object.entries({
  PATH: process.env.PATH, TZ: process.env.TZ, LANG: 'C',
  ...(process.platform === 'darwin' ? { LC_CTYPE: 'UTF-8' } : {}),
}).filter(([, v]) => v !== undefined))

type Found = { gauges: Reading['gauges']; counters: Reading['counters']; missing: Reading['missing'] }
type Source = { name: string; read: (f: Found) => Promise<void> }

const exec = (cmd: string, args: string[], timeout = PROBE_TIMEOUT_MS) => promisify(execFile)(cmd, args, { timeout, maxBuffer: OUTPUT_LIMIT, encoding: 'utf8', env: CHILD_ENV }).then(r => r.stdout)
const execOrEmpty = (cmd: string, args: string[], timeout: number) => exec(cmd, args, timeout).catch(() => '')
function withTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${PROBE_TIMEOUT_MS} ms`)), PROBE_TIMEOUT_MS); timer.unref() })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}
const file = (path: string) => withTimeout(readFile(path, 'utf8'))

function put(f: Found, g: Gauge, value: number | undefined, unit: 'bytes' | 'level', source: string, why: string) {
  if (value === undefined) f.missing[g] = why
  else f.gauges[g] = { value, unit, source }
}
function count(f: Found, c: Counter, value: number | undefined, source: string, why: string) {
  if (value === undefined) f.missing[c] = why
  else f.counters[c] = { value, source }
}

const shared: Source[] = [
  { name: 'os', read: async f => {
    f.gauges.totalRam = { value: totalmem(), unit: 'bytes', source: 'os.totalmem()' }
    f.gauges.load1 = { value: loadavg()[0]!, unit: 'load', source: 'os.loadavg() 1 min' }
    const all = cpus()
    f.gauges.logicalCpus = { value: all.length, unit: 'count', source: 'os.cpus()' }
    const t = all.reduce((s, c) => ({ busy: s.busy + c.times.user + c.times.nice + c.times.sys + c.times.irq, all: s.all + c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle }), { busy: 0, all: 0 })
    count(f, 'cpuBusy', t.busy, 'os.cpus() times', 'no CPU times')
    count(f, 'cpuAll', t.all, 'os.cpus() times', 'no CPU times')
  } },
]

const linux: Source[] = [
  { name: 'meminfo', read: async f => {
    const m = meminfo(await file('/proc/meminfo'))
    put(f, 'availableRam', m.availableBytes, 'bytes', '/proc/meminfo MemAvailable', 'no MemAvailable line')
    put(f, 'swapUsed', m.swapUsedBytes, 'bytes', '/proc/meminfo SwapTotal - SwapFree', 'no swap lines')
    if (m.zswapBytes !== undefined) f.gauges.compressedRam = { value: m.zswapBytes, unit: 'bytes', source: '/proc/meminfo Zswap' }
    else f.gauges.compressedRam = { missing: 'zswap is off or this kernel does not report it', unsupported: true, source: '/proc/meminfo' }
  } },
  { name: 'psi', read: async f => put(f, 'osPressure', psiLevel(await file('/proc/pressure/memory')), 'level', '/proc/pressure/memory avg10', 'unreadable PSI lines') },
  { name: 'vmstat', read: async f => {
    const [text, size] = await Promise.all([file('/proc/vmstat'), exec('getconf', ['PAGESIZE'])])
    const s = swapBytes(text, Number(size.trim()))
    count(f, 'swapIn', s?.in, '/proc/vmstat pswpin', 'no pswpin line')
    count(f, 'swapOut', s?.out, '/proc/vmstat pswpout', 'no pswpout line')
  } },
  { name: 'diskstats', read: async f => {
    const names = await readdir('/sys/block')
    const real = (await Promise.all(names.map(async n => (await readlink(`/sys/block/${n}`)).includes('/virtual/') ? [] : [n]))).flat()
    const d = diskstatsBytes(await file('/proc/diskstats'), new Set(real))
    count(f, 'diskRead', d?.read, '/proc/diskstats whole disks', 'no physical disk in /sys/block')
    count(f, 'diskWrite', d?.write, '/proc/diskstats whole disks', 'no physical disk in /sys/block')
  } },
]

const mac: Source[] = [
  { name: 'vm_stat', read: async f => {
    const v = vmStat(await exec('vm_stat', []))
    put(f, 'availableRam', v?.availableBytes, 'bytes', 'vm_stat free + inactive + speculative', 'unreadable vm_stat output')
    put(f, 'compressedRam', v?.compressedBytes, 'bytes', 'vm_stat pages occupied by compressor', 'unreadable vm_stat output')
    count(f, 'swapIn', v?.swapInBytes, 'vm_stat Swapins', 'unreadable vm_stat output')
    count(f, 'swapOut', v?.swapOutBytes, 'vm_stat Swapouts', 'unreadable vm_stat output')
  } },
  { name: 'swapusage', read: async f => put(f, 'swapUsed', swapUsage(await exec('sysctl', ['-n', 'vm.swapusage'])), 'bytes', 'sysctl vm.swapusage', 'unreadable vm.swapusage') },
  { name: 'pressure', read: async f => put(f, 'osPressure', macPressure(await exec('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])), 'level', 'sysctl kern.memorystatus_vm_pressure_level', 'unknown pressure level') },
  { name: 'ioreg', read: async f => {
    const d = ioregBytes(await exec('ioreg', ['-r', '-c', 'IOBlockStorageDriver', '-k', 'Statistics', '-w0']))
    count(f, 'diskRead', d?.read, 'ioreg IOBlockStorageDriver Statistics', 'no block storage statistics')
    count(f, 'diskWrite', d?.write, 'ioreg IOBlockStorageDriver Statistics', 'no block storage statistics')
  } },
]

const FAILED_BY: Record<string, (Gauge | Counter)[]> = {
  meminfo: ['availableRam', 'swapUsed', 'compressedRam'], psi: ['osPressure'], vmstat: ['swapIn', 'swapOut'], diskstats: ['diskRead', 'diskWrite'],
  vm_stat: ['availableRam', 'compressedRam', 'swapIn', 'swapOut'], swapusage: ['swapUsed'], pressure: ['osPressure'], ioreg: ['diskRead', 'diskWrite'],
  os: ['totalRam', 'load1', 'logicalCpus', 'cpuBusy', 'cpuAll'], statfs: ['freeDisk'],
}

async function runSource(s: Source, f: Found): Promise<Probe> {
  const start = performance.now()
  try {
    await withTimeout(s.read(f))
    return { name: s.name, ok: true, ms: Math.round(performance.now() - start) }
  } catch (e) {
    const error = e instanceof Error ? e.message.split('\n')[0]! : String(e)
    for (const k of FAILED_BY[s.name] ?? []) f.missing[k] ??= `${s.name}: ${error}`
    return { name: s.name, ok: false, ms: Math.round(performance.now() - start), error }
  }
}

const dataVolume = () => process.platform === 'darwin' && existsSync(MAC_DATA_VOLUME) ? MAC_DATA_VOLUME : homedir()

async function freeDisk(f: Found, path: string) {
  const s = await withTimeout(statfs(path))
  f.gauges.freeDisk = { value: s.bavail * s.bsize, unit: 'bytes', source: `statfs ${path} available to this user` }
}

const boot = async () => process.platform === 'darwin' ? kernBoot(await exec('sysctl', ['-n', 'kern.boottime'])) : (await file('/proc/sys/kernel/random/boot_id')).trim()

function footprintOf(pid: number, footprints: Map<number, number> | string | undefined): Metric {
  if (footprints === undefined) return { missing: 'ps reports resident bytes only', source: 'ps rss' }
  if (typeof footprints === 'string') return { missing: footprints, source: 'top mem' }
  const bytes = footprints.get(pid)
  return bytes === undefined ? { missing: 'not in top sample', source: 'top mem' } : { value: bytes, unit: 'bytes', source: 'top mem' }
}

export function parsePs(text: string, footprints?: Map<number, number> | string): ProcessIdentity[] {
  return text.split('\n').flatMap(l => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/)
    if (!m) return []
    const pid = Number(m[1]), started = new Date(m[3]!.replace(/^\w{3} /, ''))
    return [{ pid, startedAt: Number.isNaN(started.getTime()) ? m[3]! : started.toISOString(), residentBytes: Number(m[2]) * 1024, footprint: footprintOf(pid, footprints), command: m[4]!.slice(0, 200) }]
  }).sort((a, b) => (b.footprint.value ?? b.residentBytes) - (a.footprint.value ?? a.residentBytes) || b.residentBytes - a.residentBytes).slice(0, TOP_PROCESSES)
}

const pathMissing = (path: string) => withTimeout(stat(path)).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT')
const procCwdDeleted = (pid: number) => withTimeout(readlink(`/proc/${pid}/cwd`)).then(t => t.endsWith(' (deleted)'), () => false)

export async function userProcesses(): Promise<Proc[]> {
  const uid = String(userInfo().uid)
  const [lsofOut, psOut] = await Promise.all([
    process.platform === 'darwin' ? execOrEmpty('lsof', ['-a', '-d', 'cwd', '-u', uid, '-Fpn'], USER_PROC_TIMEOUT_MS) : undefined,
    execOrEmpty('ps', ['-o', 'pid=,pcpu=,etime=,args=', '-u', uid], USER_PROC_TIMEOUT_MS),
  ])
  if (lsofOut !== undefined) {
    const cwds = cwdsFromLsof(lsofOut)
    const gone = new Set((await Promise.all([...new Set(cwds.values())].map(async d => await pathMissing(d) ? [d] : []))).flat())
    return procsFromPs(psOut, pid => { const d = cwds.get(pid); return d !== undefined && gone.has(d) })
  }
  const rows = procsFromPs(psOut)
  return Promise.all(rows.map(async p => ({ ...p, cwdGone: await procCwdDeleted(p.pid) })))
}

async function read(): Promise<Reading> {
  const f: Found = { gauges: {}, counters: {}, missing: {} }
  const volume = dataVolume()
  let psText: string | undefined, topMap: Map<number, number> | undefined, bootId: string | undefined
  const extra: Source[] = [
    { name: 'statfs', read: g => freeDisk(g, volume) },
    { name: 'ps', read: async () => { psText = await exec('ps', ['-A', '-o', 'pid=,rss=,lstart=,comm=']) } },
    ...process.platform === 'darwin' ? [{ name: 'top', read: async () => { topMap = topFootprints(await exec('top', ['-l', '1', '-s', '0', '-stats', 'pid,mem'])) } }] : [],
    { name: 'boot', read: async () => { bootId = await boot() } },
  ]
  const own = process.platform === 'darwin' ? mac : process.platform === 'linux' ? linux : []
  const probes = await Promise.all([...shared, ...own, ...extra].map(s => runSource(s, f)))
  const topProbe = probes.find(p => p.name === 'top')
  const footprints = !topProbe ? undefined : !topProbe.ok ? `top: ${topProbe.error}` : topMap ?? 'unreadable top output'
  const processes = psText === undefined ? [] : parsePs(psText, footprints)
  if (!own.length) for (const g of ['availableRam', 'compressedRam', 'osPressure', 'swapUsed'] as const) f.gauges[g] = { missing: `${process.platform} is not supported yet`, unsupported: true, source: 'none' }
  return { host: hostname(), boot: bootId, wallMs: Date.now(), monoMs: performance.now(), dataVolume: volume, gauges: { ...f.gauges }, counters: { ...f.counters }, missing: { ...f.missing }, processes, probes }
}

export function hostSampler() {
  let last: Reading | undefined, running: Promise<HostSnapshot> | undefined
  const once = async () => {
    const start = performance.now()
    const cur = await read()
    const snap = hostSnapshot(last, cur, Math.round(performance.now() - start))
    last = cur
    return snap
  }
  return {
    sample: () => running ??= once().finally(() => { running = undefined }),
  }
}
