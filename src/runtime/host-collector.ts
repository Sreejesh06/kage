import { execFile } from 'node:child_process'
import { existsSync, readlinkSync } from 'node:fs'
import { readFile, statfs as fsStatfs } from 'node:fs/promises'
import { arch as osArch, cpus as osCpus, hostname as osHostname, platform as osPlatform } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { cwdsFromLsof, type Proc } from '../core/leftovers.ts'
import { parseDarwinSysctl, parseDfVolume, parseIoregDisk, parseProcDiskstats, parseProcLoadavg, parseProcMeminfo, parseProcPressure, parseProcStat, parseProcVmstat, parsePsInventory, parseTopFootprints, parseUserPsRows, parseVmStat } from '../core/host-parsers.ts'
import { buildHostSnapshot, markSnapshotStale, type CounterSample, type HostSnapshot, type MetricUnavailableReason, type ProbeOutcome, type ProbeStatus } from '../core/host-snapshot.ts'

const MAX_OUTPUT_BYTES = 8 << 20

type ExecOutcome = { ok: true; stdout: string; durationMs: number } | { ok: false; status: ProbeStatus; durationMs: number; detail?: string }
type StatFsResult = { bsize: number; blocks: number; bavail: number }
type CpuTimes = { times: { user: number; nice: number; sys: number; idle: number; irq: number } }

export type HostDeps = {
  platform: string; arch: string; hostname: () => string; cpus: () => CpuTimes[]
  now: () => number; monoMs: () => number; sleep: (ms: number) => Promise<void>
  exec: (file: string, args: string[], timeoutMs: number) => Promise<ExecOutcome>
  readText: (path: string) => Promise<{ ok: true; text: string; durationMs: number } | { ok: false; status: ProbeStatus; durationMs: number; detail?: string }>
  statfs: (path: string) => Promise<{ ok: true; stat: StatFsResult; durationMs: number } | { ok: false; status: ProbeStatus; durationMs: number; detail?: string }>
  exists: (path: string) => boolean; readlink: (path: string) => string
}

type CollectorOptions = { deps?: Partial<HostDeps>; probeTimeoutMs?: number; staleAfterMs?: number; maxRateGapMs?: number }
type HostCollector = { sample: (opts?: { windowMs?: number }) => Promise<HostSnapshot>; cached: (now?: number) => HostSnapshot | undefined; inFlight: () => boolean }

function errorStatus(err: unknown): ProbeStatus {
  const e = err as { code?: string; killed?: boolean; signal?: string }
  if (e?.killed || e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM') return 'timeout'
  if (e?.code === 'EACCES' || e?.code === 'EPERM') return 'permission_denied'
  return e?.code === 'ENOENT' ? 'missing_tool' : 'failed'
}

function statusToReason(s: ProbeStatus): MetricUnavailableReason {
  return s === 'timeout' || s === 'permission_denied' || s === 'missing_tool' || s === 'malformed' || s === 'unsupported' ? s : 'probe_failed'
}

const monoClock = () => Number(process.hrtime.bigint()) / 1_000_000

export function runProbeCommand(file: string, args: string[], timeoutMs = 5000): Promise<ExecOutcome> {
  const t0 = monoClock()
  return new Promise(resolve => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (err, stdout) => {
      const durationMs = Math.max(0, Math.round(monoClock() - t0))
      resolve(!err ? { ok: true, stdout, durationMs } : { ok: false, status: errorStatus(err), durationMs, detail: (err as Error).message.slice(0, 120) })
    })
  })
}

function defaultDeps(overrides: Partial<HostDeps> = {}): HostDeps {
  return {
    platform: osPlatform(), arch: osArch(), hostname: osHostname, cpus: osCpus,
    now: Date.now, monoMs: monoClock, sleep: ms => delay(ms), exec: runProbeCommand,
    readText: async path => {
      const t0 = monoClock()
      try {
        return { ok: true, text: (await readFile(path, 'utf8')).slice(0, MAX_OUTPUT_BYTES), durationMs: Math.max(0, Math.round(monoClock() - t0)) }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        return { ok: false, status: code === 'ENOENT' ? 'unsupported' : errorStatus(e), durationMs: Math.max(0, Math.round(monoClock() - t0)) }
      }
    },
    statfs: async path => {
      const t0 = monoClock()
      try {
        const s = await fsStatfs(path)
        return { ok: true, stat: { bsize: s.bsize, blocks: s.blocks, bavail: s.bavail }, durationMs: Math.max(0, Math.round(monoClock() - t0)) }
      } catch (e) {
        return { ok: false, status: errorStatus(e), durationMs: Math.max(0, Math.round(monoClock() - t0)) }
      }
    },
    exists: existsSync, readlink: readlinkSync, ...overrides,
  }
}

function sumOsCpus(cpus: CpuTimes[]): { busy: number; total: number } | undefined {
  let busy = 0, total = 0
  for (const c of cpus) {
    const b = c.times.user + c.times.nice + c.times.sys + c.times.irq
    busy += b; total += b + c.times.idle
  }
  return total > 0 ? { busy, total } : undefined
}

async function darwinCounters(d: HostDeps, timeoutMs: number, bootId: string | null) {
  const [vmRes, ioRes] = await Promise.all([d.exec('vm_stat', [], timeoutMs), d.exec('ioreg', ['-c', 'IOBlockStorageDriver', '-r', '-w0'], timeoutMs)])
  const vm = vmRes.ok ? parseVmStat(vmRes.stdout) : undefined, io = ioRes.ok ? parseIoregDisk(ioRes.stdout) : undefined, cpu = sumOsCpus(d.cpus())
  const swapReason: MetricUnavailableReason | undefined = !vmRes.ok ? statusToReason(vmRes.status) : !vm ? 'malformed' : undefined
  const diskReason: MetricUnavailableReason | undefined = !ioRes.ok ? statusToReason(ioRes.status) : !io ? 'malformed' : undefined
  const sample: CounterSample = {
    bootId, sampledAt: d.now(), monoMs: d.monoMs(),
    ...(vm?.swapInBytes !== undefined && { swapInBytes: vm.swapInBytes }), ...(vm?.swapOutBytes !== undefined && { swapOutBytes: vm.swapOutBytes }), ...(swapReason && { swapReason }),
    ...(io && { diskReadBytes: io.readBytes, diskWriteBytes: io.writeBytes }), ...(diskReason && { diskReason }),
    ...(cpu ? { cpuBusyTicks: cpu.busy, cpuTotalTicks: cpu.total } : { cpuReason: 'probe_failed' as const }),
  }
  return { sample, vmRes, vm, ioRes }
}

async function darwinDataVolume(d: HostDeps, timeoutMs: number, probes: ProbeOutcome[]) {
  const mount = '/System/Volumes/Data', st = await d.statfs(mount)
  if (st.ok && st.stat.bsize > 0 && st.stat.blocks > 0) {
    probes.push({ probe: 'statfs', source: `statfs:${mount}`, status: 'ok', durationMs: st.durationMs })
    return { source: `statfs:${mount}`, total: { value: st.stat.blocks * st.stat.bsize }, free: { value: st.stat.bavail * st.stat.bsize } }
  }
  const df = await d.exec('df', ['-kP', mount], timeoutMs), parsed = df.ok ? parseDfVolume(df.stdout, mount) : undefined
  const status: ProbeStatus = !df.ok ? df.status : parsed ? 'ok' : 'malformed'
  probes.push({ probe: 'statfs', source: `df:${mount}`, status, durationMs: st.durationMs + df.durationMs })
  if (parsed) return { source: `df:${mount}`, total: { value: parsed.totalBytes }, free: { value: parsed.freeBytes } }
  const reason = statusToReason(status)
  return { source: `statfs:${mount}`, total: { reason }, free: { reason } }
}

const DARWIN_SOURCES = { ramTotal: 'sysctl:hw.memsize', ramAvailable: 'vm_stat', ramCompressed: 'vm_stat', memoryPressure: 'sysctl:kern.memorystatus_vm_pressure_level', swap: 'vm_stat+sysctl:vm.swapusage', cpu: 'os.cpus', load: 'sysctl:vm.loadavg', cores: 'sysctl:hw.logicalcpu', disk: 'ioreg:IOBlockStorageDriver' }
const LINUX_SOURCES = { ramTotal: '/proc/meminfo', ramAvailable: '/proc/meminfo', ramCompressed: '/proc/meminfo', memoryPressure: '/proc/pressure/memory', swap: '/proc/meminfo+/proc/vmstat', cpu: '/proc/stat', load: '/proc/loadavg', cores: '/proc/stat', disk: '/proc/diskstats', volume: 'statfs:/' }

async function collectDarwin(d: HostDeps, prev: CounterSample | undefined, windowMs: number, timeoutMs: number, maxRateGapMs: number) {
  const t0 = d.monoMs(), probes: ProbeOutcome[] = []
  const sysRes = await d.exec('sysctl', ['kern.boottime', 'hw.memsize', 'hw.logicalcpu', 'vm.loadavg', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level'], timeoutMs)
  const sys = sysRes.ok ? parseDarwinSysctl(sysRes.stdout) : undefined, bootId = sys?.bootId ?? null
  probes.push({ probe: 'sysctl', source: 'sysctl', status: !sysRes.ok ? sysRes.status : sys ? 'ok' : 'malformed', durationMs: sysRes.durationMs })
  let base = prev
  if ((!base || base.bootId !== bootId) && windowMs > 0) { base = (await darwinCounters(d, timeoutMs, bootId)).sample; await d.sleep(windowMs) }
  const [cnt, vol, psRes, topRes] = await Promise.all([
    darwinCounters(d, timeoutMs, bootId), darwinDataVolume(d, timeoutMs, probes),
    d.exec('ps', ['-eo', 'pid=,ppid=,uid=,pcpu=,rss=,etime=,lstart=,comm='], timeoutMs),
    d.exec('top', ['-l', '1', '-s', '0', '-stats', 'pid,mem'], timeoutMs),
  ])
  const footprints = topRes.ok ? parseTopFootprints(topRes.stdout) : undefined, topStatus: ProbeStatus = !topRes.ok ? topRes.status : footprints ? 'ok' : 'malformed'
  probes.push(
    { probe: 'vm_stat', source: 'vm_stat', status: !cnt.vmRes.ok ? cnt.vmRes.status : cnt.vm ? 'ok' : 'malformed', durationMs: cnt.vmRes.durationMs },
    { probe: 'ioreg', source: 'ioreg:IOBlockStorageDriver', status: !cnt.ioRes.ok ? cnt.ioRes.status : cnt.sample.diskReadBytes !== undefined ? 'ok' : 'malformed', durationMs: cnt.ioRes.durationMs },
    { probe: 'ps', source: 'ps', status: psRes.ok ? 'ok' : psRes.status, durationMs: psRes.durationMs },
    { probe: 'top_footprint', source: 'top', status: topStatus, durationMs: topRes.durationMs },
  )
  const sysR: MetricUnavailableReason = !sysRes.ok ? statusToReason(sysRes.status) : 'malformed', vmR: MetricUnavailableReason = !cnt.vmRes.ok ? statusToReason(cnt.vmRes.status) : 'malformed'
  const snapshot = buildHostSnapshot({
    host: { hostname: d.hostname(), platform: d.platform, arch: d.arch }, bootId, sampledAt: cnt.sample.sampledAt, durationMs: d.monoMs() - t0, maxRateGapMs, prev: base, curr: cnt.sample,
    sources: { ...DARWIN_SOURCES, volume: vol.source },
    instant: {
      ramTotal: sys?.ramTotalBytes !== undefined ? { value: sys.ramTotalBytes } : { reason: sysR },
      ramAvailable: cnt.vm ? { value: cnt.vm.availableBytes } : { reason: vmR },
      ramCompressed: cnt.vm?.compressedBytes !== undefined ? { value: cnt.vm.compressedBytes } : { reason: cnt.vm ? 'unsupported' : vmR },
      memoryPressure: sys?.memoryPressure ? { value: sys.memoryPressure } : { reason: sysR },
      swapUsed: sys?.swapUsedBytes !== undefined ? { value: sys.swapUsedBytes } : { reason: sysR },
      loadAvg1m: sys?.loadAvg1m !== undefined ? { value: sys.loadAvg1m } : { reason: sysR },
      logicalCpus: sys?.logicalCpus !== undefined ? { value: sys.logicalCpus } : { reason: sysR },
      dataVolumeFree: vol.free, dataVolumeTotal: vol.total,
    },
    psRows: psRes.ok ? parsePsInventory(psRes.stdout) : [], footprints, footprintReason: topStatus === 'ok' ? 'probe_failed' : statusToReason(topStatus), probes,
  })
  return { snapshot, counters: cnt.sample }
}

async function linuxCounters(d: HostDeps, pageSize: number) {
  const [vmRes, statRes, diskRes] = await Promise.all([d.readText('/proc/vmstat'), d.readText('/proc/stat'), d.readText('/proc/diskstats')])
  const vm = vmRes.ok ? parseProcVmstat(vmRes.text, pageSize) : undefined, st = statRes.ok ? parseProcStat(statRes.text) : undefined, dk = diskRes.ok ? parseProcDiskstats(diskRes.text) : undefined
  const sample: CounterSample = {
    bootId: st?.bootId ?? null, sampledAt: d.now(), monoMs: d.monoMs(),
    ...(vm ? { swapInBytes: vm.swapInBytes, swapOutBytes: vm.swapOutBytes } : { swapReason: !vmRes.ok ? statusToReason(vmRes.status) : 'malformed' }),
    ...(dk ? { diskReadBytes: dk.readBytes, diskWriteBytes: dk.writeBytes } : { diskReason: !diskRes.ok ? statusToReason(diskRes.status) : 'malformed' }),
    ...(st ? { cpuBusyTicks: st.cpuBusyTicks, cpuTotalTicks: st.cpuTotalTicks } : { cpuReason: !statRes.ok ? statusToReason(statRes.status) : 'malformed' }),
  }
  return { sample, vmRes, statRes, diskRes, vm, st, dk }
}

async function collectLinux(d: HostDeps, prev: CounterSample | undefined, windowMs: number, timeoutMs: number, maxRateGapMs: number) {
  const t0 = d.monoMs(), pgRes = await d.exec('getconf', ['PAGESIZE'], timeoutMs)
  const pageSize = pgRes.ok && Number(pgRes.stdout.trim()) > 0 ? Number(pgRes.stdout.trim()) : 4096
  let base = prev
  if (!base && windowMs > 0) { base = (await linuxCounters(d, pageSize)).sample; await d.sleep(windowMs) }
  const [cnt, memRes, loadRes, psiRes, volRes, psRes] = await Promise.all([
    linuxCounters(d, pageSize), d.readText('/proc/meminfo'), d.readText('/proc/loadavg'),
    d.readText('/proc/pressure/memory'), d.statfs('/'),
    d.exec('ps', ['-eo', 'pid=,ppid=,uid=,pcpu=,rss=,etime=,lstart=,comm='], timeoutMs),
  ])
  const mem = memRes.ok ? parseProcMeminfo(memRes.text) : undefined, load = loadRes.ok ? parseProcLoadavg(loadRes.text) : undefined, psi = psiRes.ok ? parseProcPressure(psiRes.text) : undefined
  const cores = (cnt.statRes.ok ? [...cnt.statRes.text.matchAll(/^cpu\d+\s/gm)].length : 0) || d.cpus().length
  const probes: ProbeOutcome[] = [
    { probe: 'proc_meminfo', source: '/proc/meminfo', status: !memRes.ok ? memRes.status : mem ? 'ok' : 'malformed', durationMs: memRes.durationMs },
    { probe: 'proc_vmstat', source: '/proc/vmstat', status: !cnt.vmRes.ok ? cnt.vmRes.status : cnt.vm ? 'ok' : 'malformed', durationMs: cnt.vmRes.durationMs },
    { probe: 'proc_stat', source: '/proc/stat', status: !cnt.statRes.ok ? cnt.statRes.status : cnt.st ? 'ok' : 'malformed', durationMs: cnt.statRes.durationMs },
    { probe: 'proc_loadavg', source: '/proc/loadavg', status: !loadRes.ok ? loadRes.status : load !== undefined ? 'ok' : 'malformed', durationMs: loadRes.durationMs },
    { probe: 'proc_pressure', source: '/proc/pressure/memory', status: !psiRes.ok ? psiRes.status : psi ? 'ok' : 'malformed', durationMs: psiRes.durationMs },
    { probe: 'proc_diskstats', source: '/proc/diskstats', status: !cnt.diskRes.ok ? cnt.diskRes.status : cnt.dk ? 'ok' : 'malformed', durationMs: cnt.diskRes.durationMs },
    { probe: 'statfs', source: 'statfs:/', status: volRes.ok ? 'ok' : volRes.status, durationMs: volRes.durationMs },
    { probe: 'ps', source: 'ps', status: psRes.ok ? 'ok' : psRes.status, durationMs: psRes.durationMs },
  ]
  const memR: MetricUnavailableReason = !memRes.ok ? statusToReason(memRes.status) : 'malformed'
  const snapshot = buildHostSnapshot({
    host: { hostname: d.hostname(), platform: d.platform, arch: d.arch }, bootId: cnt.sample.bootId, sampledAt: cnt.sample.sampledAt, durationMs: d.monoMs() - t0, maxRateGapMs, prev: base, curr: cnt.sample,
    sources: LINUX_SOURCES,
    instant: {
      ramTotal: mem ? { value: mem.ramTotalBytes } : { reason: memR },
      ramAvailable: mem?.ramAvailableBytes !== undefined ? { value: mem.ramAvailableBytes } : { reason: mem ? 'probe_failed' : memR },
      ramCompressed: { reason: 'unsupported' },
      memoryPressure: psi ? { value: psi } : { reason: !psiRes.ok ? statusToReason(psiRes.status) : 'malformed' },
      swapUsed: mem?.swapUsedBytes !== undefined ? { value: mem.swapUsedBytes } : { reason: memR },
      loadAvg1m: load !== undefined ? { value: load } : { reason: !loadRes.ok ? statusToReason(loadRes.status) : 'malformed' },
      logicalCpus: cores > 0 ? { value: cores } : { reason: 'probe_failed' },
      dataVolumeFree: volRes.ok ? { value: volRes.stat.bavail * volRes.stat.bsize } : { reason: statusToReason(volRes.status) },
      dataVolumeTotal: volRes.ok ? { value: volRes.stat.blocks * volRes.stat.bsize } : { reason: statusToReason(volRes.status) },
    },
    psRows: psRes.ok ? parsePsInventory(psRes.stdout) : [], footprintReason: 'unsupported', probes,
  })
  return { snapshot, counters: cnt.sample }
}

let shared: HostCollector | undefined
const UNSUPPORTED_SOURCES = { ramTotal: 'none', ramAvailable: 'none', ramCompressed: 'none', memoryPressure: 'none', swap: 'none', cpu: 'none', load: 'none', cores: 'none', disk: 'none', volume: 'none' }
const UNSUPPORTED_INSTANT = { ramTotal: { reason: 'unsupported' as const }, ramAvailable: { reason: 'unsupported' as const }, ramCompressed: { reason: 'unsupported' as const }, memoryPressure: { reason: 'unsupported' as const }, swapUsed: { reason: 'unsupported' as const }, loadAvg1m: { reason: 'unsupported' as const }, logicalCpus: { reason: 'unsupported' as const }, dataVolumeFree: { reason: 'unsupported' as const }, dataVolumeTotal: { reason: 'unsupported' as const } }

export function createHostCollector(options?: CollectorOptions): HostCollector {
  if (!options) return shared ??= createHostCollector({})
  const d = defaultDeps(options.deps), timeoutMs = options.probeTimeoutMs ?? 3000
  const staleAfterMs = options.staleAfterMs ?? 2 * 60_000, maxRateGapMs = options.maxRateGapMs ?? 5 * 60_000
  let prev: CounterSample | undefined, latest: HostSnapshot | undefined, running: Promise<HostSnapshot> | undefined

  const runOnce = async (windowMs: number): Promise<HostSnapshot> => {
    if (d.platform !== 'darwin' && d.platform !== 'linux') {
      const now = d.now(), curr: CounterSample = { bootId: null, sampledAt: now, monoMs: d.monoMs(), swapReason: 'unsupported', diskReason: 'unsupported', cpuReason: 'unsupported' }
      return latest = buildHostSnapshot({ host: { hostname: d.hostname(), platform: d.platform, arch: d.arch }, bootId: null, sampledAt: now, durationMs: 0, curr, sources: UNSUPPORTED_SOURCES, instant: UNSUPPORTED_INSTANT, psRows: [], footprintReason: 'unsupported', probes: [{ probe: 'platform', source: d.platform, status: 'unsupported', durationMs: 0 }] })
    }
    const res = d.platform === 'darwin' ? await collectDarwin(d, prev, windowMs, timeoutMs, maxRateGapMs) : await collectLinux(d, prev, windowMs, timeoutMs, maxRateGapMs)
    if (res.counters.bootId) prev = res.counters
    return latest = res.snapshot
  }

  return {
    sample(opts) {
      if (running) return running
      return running = runOnce(opts?.windowMs ?? 0).finally(() => { running = undefined })
    },
    cached: (now = d.now()) => latest ? markSnapshotStale(latest, now, staleAfterMs) : undefined,
    inFlight: () => running !== undefined,
  }
}

export async function readUserProcesses(uid: number, overrides: Partial<HostDeps> = {}): Promise<Proc[]> {
  const d = defaultDeps(overrides)
  const [lsofRes, psRes] = await Promise.all([
    d.platform === 'darwin' ? d.exec('lsof', ['-a', '-d', 'cwd', '-u', String(uid), '-Fpn'], 10_000) : Promise.resolve(undefined),
    d.exec('ps', ['-o', 'pid=,pcpu=,etime=,args=', '-u', String(uid)], 10_000),
  ])
  if (!psRes.ok) return []
  const macCwds = lsofRes?.ok ? cwdsFromLsof(lsofRes.stdout) : undefined
  const isCwdGone = (pid: number) => {
    if (macCwds) { const cwd = macCwds.get(pid); return !!cwd && !d.exists(cwd) }
    if (d.platform === 'darwin') return false
    try { return d.readlink(`/proc/${pid}/cwd`).endsWith(' (deleted)') } catch { return false }
  }
  return parseUserPsRows(psRes.stdout, isCwdGone)
}
