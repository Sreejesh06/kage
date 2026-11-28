import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHostCollector, readUserProcesses, runProbeCommand, type HostDeps } from '../host-collector.ts'

function darwinFixtureExec(getStep: () => number, calls: string[]): HostDeps['exec'] {
  return async (file, args) => {
    const step = getStep()
    calls.push(`${file} ${args.join(' ')}`.trim())
    if (file === 'sysctl') {
      return {
        ok: true, durationMs: 4,
        stdout: [
          'kern.boottime: { sec = 1795836474, usec = 0 } Sat Nov 28 08:57:54 2026',
          'hw.memsize: 17179869184', 'hw.logicalcpu: 4', 'vm.loadavg: { 1.50 1.25 1.10 }',
          'vm.swapusage: total = 4096.00M  used = 2048.00M  free = 2048.00M',
          'kern.memorystatus_vm_pressure_level: 1',
        ].join('\n'),
      }
    }
    if (file === 'vm_stat') {
      return {
        ok: true, durationMs: 4,
        stdout: [
          'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
          'Pages free: 80000.', 'Pages active: 200000.', 'Pages inactive: 120000.', 'Pages speculative: 10000.',
          'Pages wired down: 100000.', 'Pages purgeable: 4000.', 'File-backed pages: 150000.',
          'Pages occupied by compressor: 50000.', `Swapins: ${1000 + step * 10}.`, `Swapouts: ${2000 + step * 20}.`,
        ].join('\n'),
      }
    }
    if (file === 'ioreg') return { ok: true, durationMs: 8, stdout: `"Statistics" = {"Bytes (Read)"=${10_000_000 + step * 2_000_000},"Bytes (Write)"=${5_000_000 + step * 1_000_000}}` }
    if (file === 'ps') return { ok: true, durationMs: 6, stdout: '  701     1   501  12.5  20480    12:00 Sat Nov 28 09:00:00 2026 SECRET=hidden_tok /usr/local/bin/node\n' }
    if (file === 'top') return { ok: true, durationMs: 25, stdout: 'Processes: 1 total\n\nPID    MEM\n701    32M\n' }
    return { ok: false, status: 'missing_tool', durationMs: 1 }
  }
}

function fakeDarwinDeps(overrides: Partial<HostDeps> = {}) {
  let wall = 1_795_850_000_000, mono = 50_000, step = 0
  const calls: string[] = []
  const deps: HostDeps = {
    platform: 'darwin', arch: 'arm64', hostname: () => 'mac-dev-box',
    cpus: () => Array.from({ length: 4 }, () => ({ times: { user: 1000 + step * 250, nice: 0, sys: 500 + step * 150, idle: 8500 + step * 600, irq: 0 } })),
    now: () => wall, monoMs: () => mono, sleep: async ms => { wall += ms; mono += ms; step += 1 },
    exists: p => p !== '/gone/worktree', readlink: () => '',
    statfs: async path => {
      calls.push(`statfs:${path}`)
      const bavail = path === '/System/Volumes/Data' ? 10_000_000 : 50_000_000
      return { ok: true, durationMs: 1, stat: { bsize: 4096, blocks: 60_000_000, bavail } }
    },
    readText: async () => ({ ok: false, status: 'unsupported', durationMs: 0 }),
    exec: darwinFixtureExec(() => step, calls),
    ...overrides,
  }
  return { deps, calls, advance(ms: number) { wall += ms; mono += ms; step += 1 } }
}

function fakeLinuxDeps(overrides: Partial<HostDeps> = {}) {
  let wall = 1_795_850_000_000
  let mono = 10_000
  let step = 0
  const files = (): Record<string, string> => ({
    '/proc/meminfo': 'MemTotal: 8388608 kB\nMemAvailable: 3145728 kB\nSwapTotal: 4194304 kB\nSwapFree: 3145728 kB\n',
    '/proc/vmstat': `pswpin ${100 + step * 5}\npswpout ${200}\n`,
    '/proc/stat': `cpu  ${2000 + step * 300} 0 ${500 + step * 100} ${7500 + step * 600} 0 0 0 0 0 0\nbtime 1795800000\n`,
    '/proc/loadavg': '0.80 0.60 0.50 1/200 1000\n',
    '/proc/pressure/memory': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    '/proc/diskstats': ` 259 0 nvme0n1 10 0 ${4000 + step * 1000} 5 10 0 ${2000 + step * 500} 5 0 5 10\n`,
  })
  const deps: HostDeps = {
    platform: 'linux',
    arch: 'x64',
    hostname: () => 'linux-box',
    cpus: () => Array.from({ length: 2 }, () => ({ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } })),
    now: () => wall,
    monoMs: () => mono,
    sleep: async ms => { wall += ms; mono += ms; step += 1 },
    exists: () => true,
    readlink: p => p === '/proc/802/cwd' ? '/tmp/gone (deleted)' : '/srv/app',
    statfs: async () => ({ ok: true, durationMs: 1, stat: { bsize: 4096, blocks: 20_000_000, bavail: 8_000_000 } }),
    readText: async path => {
      const text = files()[path]
      return text !== undefined ? { ok: true, text, durationMs: 1 } : { ok: false, status: 'unsupported', durationMs: 1 }
    },
    exec: async file => {
      if (file === 'getconf') return { ok: true, durationMs: 1, stdout: '4096\n' }
      if (file === 'ps') {
        return {
          ok: true,
          durationMs: 4,
          stdout: '  801     1  1000   4.0  12288      600 Sat Nov 28 09:10:00 2026 /usr/bin/node\n',
        }
      }
      return { ok: false, status: 'missing_tool', durationMs: 1 }
    },
    ...overrides,
  }
  return { deps, advance(ms: number) { wall += ms; mono += ms; step += 1 } }
}

test('macOS collector queries /System/Volumes/Data, separates RSS from footprint, and computes monotonic two-sample rates', async () => {
  assert.equal(createHostCollector(), createHostCollector())
  const env = fakeDarwinDeps()
  const collector = createHostCollector({ deps: env.deps, staleAfterMs: 60_000 })
  const s1 = await collector.sample()
  assert.equal(s1.status, 'partial')
  assert.equal(s1.pressure.state, 'partial')
  assert.ok(env.calls.includes('statfs:/System/Volumes/Data'))
  assert.equal(env.calls.includes('statfs:/'), false)
  assert.equal(s1.metrics.dataVolumeFree.source, 'statfs:/System/Volumes/Data')
  assert.equal(s1.processes[0]!.residentBytes, 20480 * 1024)
  assert.equal(s1.processes[0]!.footprintBytes, 32 * 1024 * 1024)
  assert.equal(JSON.stringify(s1).includes('hidden_tok'), false)

  env.advance(10_000)
  const s2 = await collector.sample()
  assert.equal(s2.status, 'ok')
  assert.equal(s2.pressure.state, 'healthy')
  assert.equal(s2.intervalMs, 10_000)
  assert.equal(s2.metrics.swapInRate.ok && s2.metrics.swapInRate.value, (10 * 16384 * 1000) / 10_000)
  assert.equal(s2.metrics.swapOutRate.ok && s2.metrics.swapOutRate.value, (20 * 16384 * 1000) / 10_000)
  assert.equal(s2.metrics.cpuBusy.ok && s2.metrics.cpuBusy.value, 40)
  assert.equal(s2.metrics.diskReadRate.ok && s2.metrics.diskReadRate.value, 200_000)
  assert.equal(s2.metrics.diskWriteRate.ok && s2.metrics.diskWriteRate.value, 100_000)

  assert.equal(collector.cached(s2.sampledAt + 10_000)?.stale, false)
  assert.equal(collector.cached(s2.sampledAt + 65_000)?.stale, true)
})

test('Linux collector reads /proc metrics, marks compressed RAM unsupported without failing ok status, and handles windowMs', async () => {
  const env = fakeLinuxDeps()
  const collector = createHostCollector({ deps: env.deps })
  const snap = await collector.sample({ windowMs: 1000 })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.pressure.state, 'healthy')
  assert.equal(snap.intervalMs, 1000)
  assert.equal(snap.durationMs < 100, true)
  assert.equal(snap.metrics.ramCompressed.ok, false)
  if (!snap.metrics.ramCompressed.ok) assert.equal(snap.metrics.ramCompressed.reason, 'unsupported')
  assert.equal(snap.metrics.swapInRate.ok && snap.metrics.swapInRate.value, 5 * 4096)
  assert.equal(snap.metrics.diskReadRate.ok && snap.metrics.diskReadRate.value, 1000 * 512)
  assert.equal(snap.processes[0]!.footprintBytes, undefined)
  assert.equal(snap.processes[0]!.footprintMissingReason, 'unsupported')
})

test('single-flight collector never overlaps slow probes, keeps event loop responsive, and surfaces timeouts and permission refusals', async () => {
  let activeTop = 0
  let maxConcurrentTop = 0
  let releaseTop!: () => void
  const gate = new Promise<void>(r => { releaseTop = r })
  const baseExec = darwinFixtureExec(() => 0, [])
  const env = fakeDarwinDeps({
    exec: async (file, args, timeoutMs) => {
      if (file === 'top') {
        activeTop += 1
        maxConcurrentTop = Math.max(maxConcurrentTop, activeTop)
        await gate
        activeTop -= 1
        return { ok: false, status: 'timeout', durationMs: timeoutMs, detail: 'timed out' }
      }
      if (file === 'ioreg') return { ok: false, status: 'permission_denied', durationMs: 2 }
      if (file === 'vm_stat') return { ok: false, status: 'missing_tool', durationMs: 1 }
      return baseExec(file, args, timeoutMs)
    },
  })
  const collector = createHostCollector({ deps: env.deps })
  const p1 = collector.sample()
  const p2 = collector.sample()
  assert.equal(collector.inFlight(), true)
  let ticked = false
  await new Promise<void>(r => setImmediate(() => { ticked = true; r() }))
  assert.equal(ticked, true)
  releaseTop()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(collector.inFlight(), false)
  assert.equal(maxConcurrentTop, 1)
  assert.equal(r1, r2)
  assert.equal(r1.status, 'partial')
  assert.equal(r1.probes.find(p => p.probe === 'top_footprint')?.status, 'timeout')
  assert.equal(r1.probes.find(p => p.probe === 'ioreg')?.status, 'permission_denied')
  assert.equal(r1.probes.find(p => p.probe === 'vm_stat')?.status, 'missing_tool')
  if (!r1.metrics.ramAvailable.ok) assert.equal(r1.metrics.ramAvailable.reason, 'missing_tool')
  assert.equal(r1.processes[0]!.footprintBytes, undefined)
  assert.equal(r1.processes[0]!.footprintMissingReason, 'timeout')
})

test('collector handles 10x process counts (~5000 processes) cleanly and readUserProcesses feeds leftover checks', async () => {
  const bigPs = Array.from({ length: 5000 }, (_, i) =>
    `  ${1000 + i}     1   501   0.1   4096    01:00 Sat Nov 28 09:00:00 2026 /usr/bin/worker-${i % 20}`,
  ).join('\n')
  const baseExec = darwinFixtureExec(() => 0, [])
  const env = fakeDarwinDeps({
    exec: async (file, args, timeoutMs) => {
      if (file === 'ps' && args.includes('-eo')) return { ok: true, durationMs: 12, stdout: bigPs }
      if (file === 'ps' && args.includes('-u')) {
        return { ok: true, durationMs: 5, stdout: '  901  25.0 15:00 node --test a.test.ts\n  902   1.0 00:20 zsh\n' }
      }
      if (file === 'lsof') return { ok: true, durationMs: 5, stdout: 'p901\nn/srv/live\np902\nn/gone/worktree\n' }
      return baseExec(file, args, timeoutMs)
    },
  })
  const collector = createHostCollector({ deps: env.deps })
  const snap = await collector.sample({ windowMs: 500 })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.processes.length, 5000)

  const userProcs = await readUserProcesses(501, env.deps)
  assert.deepEqual(userProcs, [
    { pid: 901, cpu: 25, ageSec: 900, cwdGone: false, command: 'node --test a.test.ts' },
    { pid: 902, cpu: 1, ageSec: 20, cwdGone: true, command: 'zsh' },
  ])
})

test('live host collector samples the current OS without throwing or returning unavailable', async () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  const snap = await createHostCollector({ probeTimeoutMs: 5000 }).sample({ windowMs: 100 })
  assert.notEqual(snap.status, 'unavailable')
  assert.equal(snap.metrics.ramTotal.ok && snap.metrics.ramTotal.value > 0, true)
  assert.equal(snap.metrics.logicalCpus.ok && snap.metrics.logicalCpus.value > 0, true)
  assert.equal(snap.metrics.dataVolumeTotal.ok && snap.metrics.dataVolumeTotal.value > 0, true)
  assert.ok(snap.processes.length > 0)
})

test('runProbeCommand enforces fixed-arg timeouts with SIGKILL, reports missing tools and sets C locale', async () => {
  const missing = await runProbeCommand('/nonexistent-kage-probe-bin', [], 500)
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.status, 'missing_tool')

  const hung = await runProbeCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 80)
  assert.equal(hung.ok, false)
  if (!hung.ok) assert.equal(hung.status, 'timeout')

  const envOut = await runProbeCommand(process.execPath, ['-e', 'process.stdout.write(`${process.env.LC_ALL}:${process.env.HOME ?? "none"}`)'], 2000)
  assert.equal(envOut.ok, true)
  if (envOut.ok) assert.equal(envOut.stdout, 'C:none')
})
