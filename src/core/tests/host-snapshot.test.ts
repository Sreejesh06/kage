import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseByteSize,
  parseDarwinSysctl,
  parseDfVolume,
  parseIoregDisk,
  parseProcDiskstats,
  parseProcLoadavg,
  parseProcMeminfo,
  parseProcPressure,
  parseProcStat,
  parseProcVmstat,
  parsePsInventory,
  parseTopFootprints,
  parseVmStat,
  sanitizeProcessName,
} from '../host-parsers.ts'
import {
  attachProcessFootprints,
  buildHostSnapshot,
  HOST_SNAPSHOT_VERSION,
  markSnapshotStale,
  unsupportedSnapshot,
  type CounterSample,
  type SnapshotInput,
} from '../host-snapshot.ts'

const MAC_SYSCTL = [
  'kern.boottime: { sec = 1795836474, usec = 855826 } Sat Nov 28 08:57:54 2026',
  'hw.memsize: 17179869184',
  'hw.logicalcpu: 8',
  'vm.loadavg: { 2.40 2.10 1.95 }',
  'vm.swapusage: total = 8192.00M  used = 6144.00M  free = 2048.00M  (encrypted)',
  'kern.memorystatus_vm_pressure_level: 1',
].join('\n')

const MAC_VMSTAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               60000.',
  'Pages active:                            240000.',
  'Pages inactive:                          180000.',
  'Pages speculative:                        10000.',
  'Pages wired down:                        150000.',
  'Pages purgeable:                           5000.',
  'File-backed pages:                       190000.',
  'Anonymous pages:                         230000.',
  'Pages occupied by compressor:            120000.',
  'Pageins:                                 100000.',
  'Pageouts:                                  2000.',
  'Swapins:                                   5000.',
  'Swapouts:                                  8000.',
].join('\n')

const MAC_IOREG = [
  '  |   "Statistics" = {"Operations (Write)"=100,"Bytes (Read)"=104857600,"Bytes (Write)"=52428800,"Operations (Read)"=200}',
  '  |   "Statistics" = {"Operations (Write)"=10,"Bytes (Read)"=10485760,"Bytes (Write)"=5242880,"Operations (Read)"=20}',
].join('\n')

const LINUX_MEMINFO = [
  'MemTotal:       16777216 kB',
  'MemFree:         1048576 kB',
  'MemAvailable:    6291456 kB',
  'Buffers:          524288 kB',
  'Cached:          4194304 kB',
  'SwapTotal:       8388608 kB',
  'SwapFree:        2097152 kB',
].join('\n')

function baseInput(overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  const prev: CounterSample = {
    bootId: 'darwin:1795836474',
    sampledAt: 1_000_000,
    monoMs: 10_000,
    swapInBytes: 100 * 16384,
    swapOutBytes: 200 * 16384,
    diskReadBytes: 100_000_000,
    diskWriteBytes: 50_000_000,
    cpuBusyTicks: 2000,
    cpuTotalTicks: 10_000,
  }
  const curr: CounterSample = {
    bootId: 'darwin:1795836474',
    sampledAt: 1_010_000,
    monoMs: 20_000,
    swapInBytes: 100 * 16384,
    swapOutBytes: 200 * 16384,
    diskReadBytes: 120_000_000,
    diskWriteBytes: 60_000_000,
    cpuBusyTicks: 4000,
    cpuTotalTicks: 20_000,
  }
  return {
    host: { hostname: 'box-alpha', platform: 'darwin', arch: 'arm64' },
    bootId: 'darwin:1795836474',
    sampledAt: 1_010_000,
    durationMs: 42,
    prev,
    curr,
    sources: {
      ramTotal: 'sysctl:hw.memsize',
      ramAvailable: 'vm_stat',
      ramCompressed: 'vm_stat',
      memoryPressure: 'sysctl:kern.memorystatus_vm_pressure_level',
      swap: 'sysctl:vm.swapusage',
      cpu: 'os.cpus',
      load: 'sysctl:vm.loadavg',
      cores: 'sysctl:hw.logicalcpu',
      disk: 'ioreg:IOBlockStorageDriver',
      volume: 'statfs:/System/Volumes/Data',
    },
    instant: {
      ramTotal: { value: 16 * 1024 ** 3 },
      ramAvailable: { value: 4 * 1024 ** 3 },
      ramCompressed: { value: 2 * 1024 ** 3 },
      memoryPressure: { value: 'normal' },
      swapUsed: { value: 6 * 1024 ** 3 },
      loadAvg1m: { value: 2.1 },
      logicalCpus: { value: 8 },
      dataVolumeFree: { value: 80 * 1024 ** 3 },
      dataVolumeTotal: { value: 256 * 1024 ** 3 },
    },
    psRows: [],
    probes: [{ probe: 'sysctl', source: 'sysctl', status: 'ok', durationMs: 8 }],
    ...overrides,
  }
}

test('macOS parsers extract page-sized RAM, compressed pages, swap, pressure, disk bytes and footprints', () => {
  const sys = parseDarwinSysctl(MAC_SYSCTL)
  assert.deepEqual(sys, {
    bootId: 'darwin:1795836474',
    ramTotalBytes: 17179869184,
    logicalCpus: 8,
    loadAvg1m: 2.4,
    swapUsedBytes: 6144 * 1024 * 1024,
    memoryPressure: 'normal',
  })
  const vm = parseVmStat(MAC_VMSTAT)
  assert.ok(vm)
  assert.equal(vm.pageSize, 16384)
  assert.equal(vm.availableBytes, (60_000 + 10_000 + 190_000 + 5000) * 16384)
  assert.equal(vm.compressedBytes, 120_000 * 16384)
  assert.equal(vm.swapInBytes, 5000 * 16384)
  assert.equal(vm.swapOutBytes, 8000 * 16384)
  assert.deepEqual(parseIoregDisk(MAC_IOREG), { readBytes: 115_343_360, writeBytes: 57_671_680 })
  const fp = parseTopFootprints('Processes: 10 total\n\nPID    MEM\n101    51M+\n202    849K\n')
  assert.deepEqual([...(fp ?? [])], [[101, 51 * 1024 * 1024], [202, 849 * 1024]])
  assert.equal(parseByteSize('2.5G'), 2.5 * 1024 ** 3)
})

test('Linux parsers read /proc/meminfo, vmstat, stat, loadavg, PSI memory pressure and whole-disk diskstats', () => {
  assert.deepEqual(parseProcMeminfo(LINUX_MEMINFO), {
    ramTotalBytes: 16777216 * 1024,
    ramAvailableBytes: 6291456 * 1024,
    swapUsedBytes: (8388608 - 2097152) * 1024,
  })
  assert.deepEqual(parseProcVmstat('pgpgin 100\npswpin 12\npswpout 34\n', 4096), {
    swapInBytes: 12 * 4096,
    swapOutBytes: 34 * 4096,
  })
  assert.deepEqual(parseProcStat('cpu  1000 50 350 8500 100 0 0 0 0 0\ncpu0 500 25 175 4250 50 0 0 0 0 0\nbtime 1795800000\n'), {
    bootId: 'linux:1795800000',
    cpuBusyTicks: 1400,
    cpuTotalTicks: 10_000,
  })
  assert.equal(parseProcLoadavg('1.75 1.20 0.95 2/410 9912\n'), 1.75)
  assert.equal(parseProcPressure('some avg10=0.20 avg60=0.10 avg300=0.05 total=100\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'), 'normal')
  assert.equal(parseProcPressure('some avg10=8.50 avg60=4.00 avg300=1.00 total=900\nfull avg10=1.20 avg60=0.50 avg300=0.10 total=200\n'), 'warn')
  assert.equal(parseProcPressure('some avg10=30.00 avg60=12.00 avg300=5.00 total=5000\nfull avg10=7.00 avg60=3.00 avg300=1.00 total=1200\n'), 'critical')
  const disks = [
    ' 259 0 nvme0n1 100 0 2000 50 80 0 1000 40 0 30 90',
    ' 259 1 nvme0n1p1 90 0 1800 45 70 0 900 35 0 25 80',
    '   7 0 loop0 10 0 500 1 0 0 0 0 0 1 1',
    '   8 0 sda 50 0 1000 20 40 0 500 15 0 10 35',
    '   8 1 sda1 50 0 1000 20 40 0 500 15 0 10 35',
  ].join('\n')
  assert.deepEqual(parseProcDiskstats(disks), { readBytes: 3000 * 512, writeBytes: 1500 * 512 })
})

test('df parser enforces expected mount so sealed macOS root never impersonates the writable data volume', () => {
  const rootDf = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 239362496 16944196 1930264 90% /\n'
  const dataDf = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 239362496 192290604 20971520 90% /System/Volumes/Data\n'
  assert.equal(parseDfVolume(rootDf, '/System/Volumes/Data'), undefined)
  assert.deepEqual(parseDfVolume(dataDf, '/System/Volumes/Data'), {
    totalBytes: 239362496 * 1024,
    freeBytes: 20971520 * 1024,
    mount: '/System/Volumes/Data',
  })
})

test('malformed outputs return undefined instead of inventing zeros', () => {
  assert.equal(parseVmStat('garbage without page size'), undefined)
  assert.equal(parseDarwinSysctl('nothing valid here'), undefined)
  assert.equal(parseIoregDisk('no statistics blocks'), undefined)
  assert.equal(parseTopFootprints('no pid mem header'), undefined)
  assert.equal(parseProcMeminfo('Cached: 100 kB'), undefined)
  assert.equal(parseProcVmstat('pgpgin 10'), undefined)
  assert.equal(parseProcStat('intr 1 2 3'), undefined)
  assert.equal(parseProcDiskstats('7 0 loop0 10 0 500 1 0 0 0 0 0 1 1'), undefined)
})

test('high historical swap with zero current paging classifies as healthy, never pressured', () => {
  const snap = buildHostSnapshot(baseInput({
    instant: {
      ...baseInput().instant,
      swapUsed: { value: 7.5 * 1024 ** 3 },
      memoryPressure: { value: 'normal' },
      ramAvailable: { value: 5 * 1024 ** 3 },
    },
  }))
  assert.equal(snap.schemaVersion, HOST_SNAPSHOT_VERSION)
  assert.equal(snap.status, 'ok')
  assert.equal(snap.pressure.state, 'healthy')
  assert.deepEqual(snap.pressure.reasons, [])
  assert.equal(snap.metrics.swapInRate.ok && snap.metrics.swapInRate.value, 0)
  assert.equal(snap.metrics.swapOutRate.ok && snap.metrics.swapOutRate.value, 0)
  assert.equal(snap.metrics.cpuBusy.ok && snap.metrics.cpuBusy.unit, 'percent_host')
  assert.equal(snap.metrics.cpuBusy.ok && snap.metrics.cpuBusy.value, 20)
  assert.equal(snap.metrics.diskReadRate.ok && snap.metrics.diskReadRate.value, 2_000_000)
  assert.equal(snap.metrics.diskWriteRate.ok && snap.metrics.diskWriteRate.value, 1_000_000)
  assert.equal(snap.metrics.diskThroughputRate.ok && snap.metrics.diskThroughputRate.value, 3_000_000)
})

test('active paging, exhausted RAM and full data volume classify as pressured or critical with explicit reasons', () => {
  const base = baseInput()
  const paging = buildHostSnapshot(baseInput({
    curr: { ...base.curr, swapOutBytes: base.prev!.swapOutBytes! + 250 * 1024 * 1024 },
    instant: {
      ...base.instant,
      ramAvailable: { value: 300 * 1024 * 1024 },
      memoryPressure: { value: 'critical' },
      dataVolumeFree: { value: 1 * 1024 ** 3 },
    },
  }))
  assert.equal(paging.pressure.state, 'critical')
  assert.ok(paging.pressure.reasons.includes('os_memory_pressure_critical'))
  assert.ok(paging.pressure.reasons.includes('active_swap_paging'))
  assert.ok(paging.pressure.reasons.includes('ram_exhausted'))
  assert.ok(paging.pressure.reasons.includes('data_volume_critical'))
})

test('first sample, reboot, counter reset, sleep and clock changes omit rates with explicit reasons and never report healthy', () => {
  const base = baseInput()
  const first = buildHostSnapshot(baseInput({ prev: undefined }))
  assert.equal(first.intervalMs, null)
  assert.equal(first.status, 'partial')
  assert.equal(first.pressure.state, 'partial')
  assert.equal(first.metrics.swapOutRate.ok, false)
  if (!first.metrics.swapOutRate.ok) assert.equal(first.metrics.swapOutRate.reason, 'first_sample')
  assert.equal('value' in first.metrics.swapOutRate, false)

  const rebooted = buildHostSnapshot(baseInput({ prev: { ...base.prev!, bootId: 'darwin:1700000000' } }))
  assert.equal(rebooted.status, 'partial')
  assert.equal(rebooted.pressure.state, 'partial')
  if (!rebooted.metrics.swapInRate.ok) assert.equal(rebooted.metrics.swapInRate.reason, 'boot_changed')

  const reset = buildHostSnapshot(baseInput({
    curr: { ...base.curr, swapOutBytes: 10, diskReadBytes: 10, cpuBusyTicks: 10 },
  }))
  assert.equal(reset.status, 'partial')
  if (!reset.metrics.swapOutRate.ok) assert.equal(reset.metrics.swapOutRate.reason, 'counter_reset')
  if (!reset.metrics.diskReadRate.ok) assert.equal(reset.metrics.diskReadRate.reason, 'counter_reset')
  if (!reset.metrics.cpuBusy.ok) assert.equal(reset.metrics.cpuBusy.reason, 'counter_reset')

  const slept = buildHostSnapshot(baseInput({
    curr: { ...base.curr, sampledAt: base.prev!.sampledAt + 600_000, monoMs: base.prev!.monoMs + 10_000 },
  }))
  assert.equal(slept.status, 'partial')
  assert.equal(slept.pressure.state, 'partial')
  if (!slept.metrics.swapOutRate.ok) assert.equal(slept.metrics.swapOutRate.reason, 'clock_skew_or_sleep')

  const clockBack = buildHostSnapshot(baseInput({
    curr: { ...base.curr, sampledAt: base.prev!.sampledAt - 5000, monoMs: base.prev!.monoMs + 10_000 },
  }))
  if (!clockBack.metrics.cpuBusy.ok) assert.equal(clockBack.metrics.cpuBusy.reason, 'clock_skew_or_sleep')

  const subMs = buildHostSnapshot(baseInput({
    curr: { ...base.curr, sampledAt: base.prev!.sampledAt + 1, monoMs: base.prev!.monoMs + 0.4 },
  }))
  if (!subMs.metrics.swapInRate.ok) assert.equal(subMs.metrics.swapInRate.reason, 'clock_skew_or_sleep')

  const prevDiskPerm = buildHostSnapshot(baseInput({
    prev: {
      ...base.prev!,
      swapInBytes: undefined, swapOutBytes: undefined, swapReason: 'timeout',
      diskReadBytes: undefined, diskWriteBytes: undefined, diskReason: 'permission_denied',
    },
  }))
  if (!prevDiskPerm.metrics.swapInRate.ok) assert.equal(prevDiskPerm.metrics.swapInRate.reason, 'timeout')
  if (!prevDiskPerm.metrics.diskReadRate.ok) assert.equal(prevDiskPerm.metrics.diskReadRate.reason, 'permission_denied')
})

test('Linux unsupported metrics do not degrade status when all Linux readings are present, while total failure is unavailable', () => {
  const base = baseInput({
    host: { hostname: 'box-linux', platform: 'linux', arch: 'x64' },
    bootId: 'linux:1795800000',
    prev: { ...baseInput().prev!, bootId: 'linux:1795800000' },
    curr: { ...baseInput().curr, bootId: 'linux:1795800000' },
    instant: {
      ...baseInput().instant,
      ramCompressed: { reason: 'unsupported' },
      memoryPressure: { reason: 'unsupported' },
    },
  })
  const okLinux = buildHostSnapshot(base)
  assert.equal(okLinux.status, 'ok')
  assert.equal(okLinux.pressure.state, 'healthy')

  const dead = buildHostSnapshot({
    ...base,
    bootId: null,
    prev: undefined,
    curr: { bootId: null, sampledAt: 1000, monoMs: 100, swapReason: 'probe_failed', diskReason: 'probe_failed', cpuReason: 'probe_failed' },
    instant: {
      ramTotal: { reason: 'probe_failed' },
      ramAvailable: { reason: 'probe_failed' },
      ramCompressed: { reason: 'unsupported' },
      memoryPressure: { reason: 'unsupported' },
      swapUsed: { reason: 'probe_failed' },
      loadAvg1m: { reason: 'probe_failed' },
      logicalCpus: { reason: 'probe_failed' },
      dataVolumeFree: { reason: 'probe_failed' },
      dataVolumeTotal: { reason: 'probe_failed' },
    },
  })
  assert.equal(dead.status, 'unavailable')
  assert.equal(dead.pressure.state, 'unavailable')

  const win32 = unsupportedSnapshot({ hostname: 'win-box', platform: 'win32', arch: 'x64' }, 5000, 100)
  assert.equal(win32.status, 'unavailable')
  assert.equal(win32.pressure.state, 'unavailable')
})

test('process rows keep PID + startTime, separate residentBytes from footprintBytes, state single-core CPU and strip secrets', () => {
  const psText = [
    '  501     1   501 145.2  32768 01:10:05 Sat Nov 28 08:58:03 2026 /opt/bin/node --token=sk-secret-9999',
    '  502   501   501   2.0  16384    05:12 Sat Nov 28 10:00:00 2026 API_KEY=super_secret_val python3 https://secret-token:pass@internal/path',
    '  503     2     0   0.0      0 01:10:05 Sat Nov 28 08:58:03 2026 kworker/0:0H-kblockd',
    '  504     2     0   0.0      0 01:10:05 Sat Nov 28 08:58:03 2026 ksoftirqd/0',
    '  505   501   501   0.0   4096    00:10 Sat Nov 28 10:00:00 2026 SECRET_ONLY=sk-live-standalone',
    '  506   501   501   0.0   4096    00:10 Sat Nov 28 10:00:00 2026 https://admin:top_secret_pw@db.internal:5432/prod',
  ].join('\n')
  const rows = parsePsInventory(psText)
  assert.equal(rows.length, 6)
  assert.deepEqual(rows[0]!.startTime, 'Sat Nov 28 08:58:03 2026')
  assert.equal(rows[0]!.name, 'node')
  assert.equal(rows[1]!.name, 'python3')
  assert.equal(rows[2]!.name, 'kworker/0:0H-kblockd')
  assert.equal(rows[3]!.name, 'ksoftirqd/0')
  assert.equal(rows[4]!.name, 'unknown')
  assert.equal(rows[5]!.name, 'unknown')
  assert.equal(sanitizeProcessName('DB_PASS=topsecret123 /usr/local/bin/postgres -D /data'), 'postgres')
  assert.equal(sanitizeProcessName('secret-client-folder/worker.sh'), 'worker.sh')
  const serialized = JSON.stringify(rows)
  assert.equal(serialized.includes('sk-secret-9999'), false)
  assert.equal(serialized.includes('super_secret_val'), false)
  assert.equal(serialized.includes('secret-token'), false)
  assert.equal(serialized.includes('sk-live-standalone'), false)
  assert.equal(serialized.includes('top_secret_pw'), false)

  const attached = attachProcessFootprints(rows, new Map([[501, 64 * 1024 * 1024]]), undefined, new Set([502]))
  assert.equal(attached[0]!.residentBytes, 32768 * 1024)
  assert.equal(attached[0]!.footprintBytes, 64 * 1024 * 1024)
  assert.equal(attached[0]!.cpuNormalization, 'single_core_100')
  assert.equal(attached[1]!.residentBytes, 16384 * 1024)
  assert.equal(attached[1]!.footprintBytes, undefined)
  assert.equal('footprintBytes' in attached[1]!, false)
  assert.equal(attached[1]!.footprintMissingReason, 'process_exited')
  assert.equal(attached[1]!.cwdGone, true)

  const snap = buildHostSnapshot(baseInput({ psRows: rows, footprints: new Map([[501, 64 * 1024 * 1024]]) }))
  assert.equal(markSnapshotStale(snap, snap.sampledAt + 5000, 60_000).stale, false)
  assert.equal(markSnapshotStale(snap, snap.sampledAt + 60_001, 60_000).stale, true)
})
