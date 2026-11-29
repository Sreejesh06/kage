import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { formatBytes, hostSnapshot, processLines, type ProcessIdentity, type Reading } from '../host.ts'
import { diskstatsBytes, meminfo, psiLevel, swapBytes } from '../host-linux.ts'
import { ioregBytes, kernBoot, macPressure, swapUsage, topFootprints, vmStat } from '../host-mac.ts'

const GiB = 1024 ** 3
const reading = (over: Partial<Reading> = {}): Reading => ({
  host: 'box', boot: 'b1', wallMs: 1_000_000, monoMs: 5_000, dataVolume: '/home',
  gauges: {
    totalRam: { value: 8 * GiB, unit: 'bytes', source: 'os.totalmem()' },
    availableRam: { value: 4 * GiB, unit: 'bytes', source: '/proc/meminfo MemAvailable' },
    compressedRam: { missing: 'Linux reports no compressed memory', unsupported: true, source: '/proc/meminfo' },
    osPressure: { value: 0, unit: 'level', source: '/proc/pressure/memory avg10' },
    swapUsed: { value: 3 * GiB, unit: 'bytes', source: '/proc/meminfo' },
    load1: { value: 0.5, unit: 'load', source: 'os.loadavg()' },
    logicalCpus: { value: 4, unit: 'count', source: 'os.cpus()' },
    freeDisk: { value: 50 * GiB, unit: 'bytes', source: 'statfs /home' },
  },
  counters: {
    swapIn: { value: 1000, source: '/proc/vmstat pswpin' }, swapOut: { value: 1000, source: '/proc/vmstat pswpout' },
    diskRead: { value: 0, source: '/proc/diskstats' }, diskWrite: { value: 0, source: '/proc/diskstats' },
    cpuBusy: { value: 100, source: 'os.cpus()' }, cpuAll: { value: 1000, source: 'os.cpus()' },
  },
  missing: {}, processes: [], probes: [],
  ...over,
})
const later = (prev: Reading, ms: number, counters: Partial<Record<keyof Reading['counters'], number>>, over: Partial<Reading> = {}): Reading => ({
  ...prev, wallMs: prev.wallMs + ms, monoMs: prev.monoMs + ms,
  counters: Object.fromEntries(Object.entries(prev.counters).map(([k, c]) => [k, { ...c, value: c.value + (counters[k as keyof Reading['counters']] ?? 0) }])),
  ...over,
})
const value = (m: { value?: number } | undefined) => m && 'value' in m ? m.value : undefined

describe('rates come from two samples on the same boot', () => {
  test('a first sample has no rates, and says so', () => {
    const s = hostSnapshot(undefined, reading(), 12)
    assert.equal(s.metrics.swapOutRate.missing, 'first sample: a rate needs two')
    assert.equal(s.status, 'partial')
    assert.equal(s.intervalMs, 0)
  })
  test('the counters a second sample moved become per-second rates', () => {
    const a = reading()
    const s = hostSnapshot(a, later(a, 2000, { swapOut: 4 * 1024 * 1024, diskRead: 2000, cpuBusy: 450, cpuAll: 1000 }), 12)
    assert.equal(value(s.metrics.swapOutRate), 2 * 1024 * 1024)
    assert.equal(value(s.metrics.swapInRate), 0)
    assert.equal(value(s.metrics.diskReadRate), 1000)
    assert.equal(value(s.metrics.cpuBusy), 45)
    assert.equal(s.metrics.cpuBusy.unit, 'percent of all logical CPUs')
    assert.equal(s.status, 'ok')
    assert.equal(s.intervalMs, 2000)
  })
  test('a restart between samples, a counter that went down, or a sleep gives no rate rather than a wrong one', () => {
    const a = reading()
    assert.match(hostSnapshot(a, later(a, 2000, {}, { boot: 'b2' }), 1).metrics.swapInRate.missing!, /restarted/)
    assert.match(hostSnapshot(a, later(a, 2000, { swapIn: -500 }), 1).metrics.swapInRate.missing!, /counter reset/)
    const slept = { ...later(a, 2000, { swapIn: 10 }), wallMs: a.wallMs + 3_600_000 }
    assert.match(hostSnapshot(a, slept, 1).metrics.swapInRate.missing!, /slept or the clock moved/)
    const back = { ...later(a, 2000, { swapIn: 10 }), wallMs: a.wallMs - 60_000 }
    assert.match(hostSnapshot(a, back, 1).metrics.swapInRate.missing!, /slept or the clock moved/)
  })
  test('an unknown boot on either side gives no rate, since a restart cannot be ruled out', () => {
    const a = reading({ boot: undefined })
    assert.match(hostSnapshot(a, later(a, 2000, {}), 1).metrics.swapInRate.missing!, /boot is unknown/)
  })
  test('almost no free RAM is elevated even when the OS gives no pressure reading', () => {
    const a = reading()
    const { osPressure: _, ...gauges } = a.gauges
    const low = { ...gauges, availableRam: { value: 0.2 * GiB, unit: 'bytes' as const, source: 'x' } }
    assert.equal(hostSnapshot(a, later(a, 1000, { cpuAll: 1000 }, { gauges: low }), 1).pressure.level, 'elevated')
  })
  test('a counter that could not be read keeps its reason', () => {
    const a = reading()
    const { diskRead: _, ...rest } = a.counters
    const b = { ...later(a, 2000, {}), counters: rest, missing: { diskRead: 'ioreg timed out' } }
    assert.equal(hostSnapshot(a, b, 1).metrics.diskReadRate.missing, 'ioreg timed out')
  })
})

describe('pressure is judged on current evidence, never used swap alone', () => {
  test('lots of used swap with no paging now is normal', () => {
    const a = reading()
    const s = hostSnapshot(a, later(a, 2000, { cpuAll: 1000 }), 1)
    assert.equal(s.pressure.level, 'normal')
  })
  test('the OS saying critical is critical', () => {
    const a = reading()
    const b = later(a, 2000, { cpuAll: 1000 }, { gauges: { ...a.gauges, osPressure: { value: 2, unit: 'level', source: 'x' } } })
    assert.equal(hostSnapshot(a, b, 1).pressure.level, 'critical')
  })
  test('paging over 1 MiB a second, or a CPU over 90%, is elevated and says why', () => {
    const a = reading()
    const paging = hostSnapshot(a, later(a, 1000, { swapIn: 3 * 1024 * 1024, cpuAll: 1000 }), 1).pressure
    assert.equal(paging.level, 'elevated')
    assert.match(paging.because.join(' '), /paging 3\.0 MiB\/s/)
    assert.equal(hostSnapshot(a, later(a, 1000, { cpuBusy: 950, cpuAll: 1000 }), 1).pressure.level, 'elevated')
  })
  test('almost no RAM left while swapping out is critical', () => {
    const a = reading()
    const b = later(a, 1000, { swapOut: 4096, cpuAll: 1000 }, { gauges: { ...a.gauges, availableRam: { value: 0.2 * GiB, unit: 'bytes', source: 'x' } } })
    assert.equal(hostSnapshot(a, b, 1).pressure.level, 'critical')
  })
  test('with no OS pressure and no paging rates the level is unknown, never normal', () => {
    const { osPressure: _, ...gauges } = reading().gauges
    const s = hostSnapshot(undefined, reading({ gauges, missing: { osPressure: 'sysctl refused' } }), 1)
    assert.equal(s.pressure.level, 'unknown')
    assert.equal(s.metrics.osPressure.missing, 'sysctl refused')
  })
})

describe('status', () => {
  test('a metric this OS does not have does not make the snapshot partial', () => {
    const a = reading()
    const s = hostSnapshot(a, later(a, 1000, { cpuAll: 1000 }), 1)
    assert.equal(s.metrics.compressedRam.unsupported, true)
    assert.equal(s.status, 'ok')
  })
  test('nothing read at all is unavailable', () => {
    const s = hostSnapshot(undefined, reading({ gauges: {}, counters: {} }), 1)
    assert.equal(s.status, 'unavailable')
  })
})

describe('Linux readings', () => {
  test('meminfo gives available RAM, used swap and zswap when it is on', () => {
    const m = meminfo('MemTotal:        3915300 kB\nMemAvailable:     812000 kB\nSwapTotal:       4194300 kB\nSwapFree:        1000000 kB\nZswap:             20480 kB\n')
    assert.deepEqual(m, { availableBytes: 812000 * 1024, swapUsedBytes: (4194300 - 1000000) * 1024, zswapBytes: 20480 * 1024 })
    assert.equal(meminfo('MemTotal: 1 kB\n').availableBytes, undefined)
  })
  test('PSI avg10 maps to a level', () => {
    const psi = (some: number, full: number) => `some avg10=${some} avg60=1.80 avg300=2.40 total=1\nfull avg10=${full} avg60=0.76 avg300=0.95 total=1\n`
    assert.equal(psiLevel(psi(0, 0)), 0)
    assert.equal(psiLevel(psi(12.5, 1)), 1)
    assert.equal(psiLevel(psi(40, 11)), 2)
    assert.equal(psiLevel('garbage'), undefined)
  })
  test('swap pages count in bytes at the page size', () => {
    assert.deepEqual(swapBytes('pgfault 9\npswpin 3\npswpout 5\n', 4096), { in: 3 * 4096, out: 5 * 4096 })
    assert.equal(swapBytes('pgfault 9\n', 4096), undefined)
  })
  test('diskstats sums whole disks only, in 512-byte sectors', () => {
    const text = '   8       0 sda 100 0 2000 5 50 0 4000 7 0 1 2\n   8       1 sda1 90 0 1900 5 40 0 3900 7 0 1 2\n   7       0 loop0 1 0 99 0 0 0 0 0 0 0 0\n'
    assert.deepEqual(diskstatsBytes(text, new Set(['sda'])), { read: 2000 * 512, write: 4000 * 512 })
    assert.equal(diskstatsBytes(text, new Set()), undefined)
  })
})

describe('macOS readings', () => {
  const vm = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            200000.
Pages inactive:                          150000.
Pages speculative:                         5000.
Pages throttled:                              0.
Pages wired down:                         90000.
Pages purgeable:                           3000.
"Translation faults":                 123456789.
Pages occupied by compressor:             60000.
Swapins:                                   4000.
Swapouts:                                  9000.
`
  test('vm_stat gives available, compressed and swap totals at its own page size', () => {
    assert.deepEqual(vmStat(vm), { availableBytes: (10000 + 150000 + 5000) * 16384, compressedBytes: 60000 * 16384, swapInBytes: 4000 * 16384, swapOutBytes: 9000 * 16384 })
    assert.equal(vmStat('nonsense'), undefined)
  })
  test('swapusage reads used swap in whole bytes across units, including 0.00B', () => {
    assert.equal(swapUsage('total = 0.00M  used = 0.00B  free = 0.00B  (encrypted)'), 0)
    assert.equal(swapUsage('total = 1024.00B  used = 512B  free = 512B'), 512)
    assert.equal(swapUsage('total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)'), 1024.5 * 1024 ** 2)
    assert.equal(swapUsage('total = 5120.00M  used = 3830.19M  free = 1289.81M  (encrypted)'), Math.round(3830.19 * 1024 ** 2))
    assert.equal(swapUsage('total = 4.00G  used = 1.25G  free = 2.75G'), 1.25 * GiB)
    assert.equal(swapUsage(''), undefined)
  })
  test('topFootprints reads the PID MEM table in bytes, including suffixed PIDs, and ignores headers, deltas and N/A', () => {
    const top = 'Processes: 440 total\nPhysMem: 7516M used\n\nPID    MEM  \n101    0B\n202    4289K+\n303    15M- \n404    1.5G*\n505    2T\n606    N/A\n707*   240M\n808-   64K+\n909+   1G\n'
    assert.deepEqual([...(topFootprints(top) ?? [])], [
      [101, 0], [202, 4289 * 1024], [303, 15 * 1024 ** 2], [404, Math.round(1.5 * GiB)], [505, 2 * 1024 ** 4],
      [707, 240 * 1024 ** 2], [808, 64 * 1024], [909, GiB],
    ])
    assert.equal(topFootprints('Processes: 1 total\n'), undefined)
    assert.equal(topFootprints('PID    MEM  \n606    N/A\n'), undefined)
  })
  test('the kernel pressure level maps 1, 2 and 4 to normal, warn and critical', () => {
    assert.deepEqual(['1', '2', '4', '7', ''].map(macPressure), [0, 1, 2, undefined, undefined])
  })
  test('ioreg block storage statistics sum read and written bytes', () => {
    const text = '    |   "Statistics" = {"Operations (Write)"=10,"Bytes (Read)"=1000,"Bytes (Write)"=500}\n    |   "Statistics" = {"Bytes (Read)"=24,"Bytes (Write)"=6}\n'
    assert.deepEqual(ioregBytes(text), { read: 1024, write: 506 })
    assert.equal(ioregBytes('none'), undefined)
  })
  test('kern.boottime names the boot by its seconds', () => {
    assert.equal(kernBoot('{ sec = 1732850000, usec = 123456 } Fri Nov 29 10:13:20 2024'), '1732850000')
    assert.equal(kernBoot(''), undefined)
  })
})

describe('process table lines keep footprint and resident bytes distinct', () => {
  const proc = (pid: number, rssMiB: number, footprint: ProcessIdentity['footprint'], command: string): ProcessIdentity => ({
    pid, startedAt: '2026-11-01T09:00:00.000Z', residentBytes: rssMiB * 1024 ** 2, footprint, command,
  })
  test('when footprints exist, both columns show and a missing row says n/a without em-dashes', () => {
    assert.equal(formatBytes(512 * 1024 ** 2), '512 MiB')
    assert.equal(formatBytes(1.5 * GiB), '1.5 GiB')
    const lines = processLines([
      proc(1234, 920, { value: Math.round(1.4 * GiB), unit: 'bytes', source: 'top mem' }, '/Applications/Safari'),
      proc(5678, 48, { missing: 'not in top sample', source: 'top mem' }, '/usr/bin/node'),
    ])
    assert.deepEqual(lines, [
      '  Most physical footprint',
      '  FOOTPRINT   RESIDENT      PID  COMMAND',
      '    1.4 GiB    920 MiB     1234  /Applications/Safari',
      '        n/a     48 MiB     5678  /usr/bin/node',
    ])
    assert.ok(lines.every(l => !/[\u2013\u2014]/.test(l)))
  })
  test('when no displayed row has a footprint, only resident bytes are shown', () => {
    const lines = processLines([
      proc(812, 200, { missing: 'not in top sample', source: 'top mem' }, '/usr/bin/node'),
      proc(900, 50, { value: 60 * 1024 ** 2, unit: 'bytes', source: 'top mem' }, '/usr/bin/git'),
    ], 1)
    assert.deepEqual(lines, [
      '  Most resident memory',
      '   RESIDENT      PID  COMMAND',
      '    200 MiB      812  /usr/bin/node',
    ])
    assert.deepEqual(processLines([]), [])
  })
})
