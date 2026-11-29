import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostSampler, parsePs, userProcesses } from '../host.ts'

describe('ps lines become process identities', () => {
  const samplePs = [
    '    1 10824 Sat Oct 17 20:26:37 2026 /sbin/init',
    '  812 204800 Sun Nov  1 09:00:00 2026 /usr/bin/node',
    '  999 51200 Sun Nov  1 09:05:00 2026 /usr/bin/git',
    'bad line',
  ].join('\n')
  test('pid, start time and resident bytes, largest first, with no footprint guessed from RSS', () => {
    const out = parsePs(samplePs)
    assert.deepEqual(out.map(p => [p.pid, p.residentBytes, p.command]), [
      [812, 204800 * 1024, '/usr/bin/node'], [999, 51200 * 1024, '/usr/bin/git'], [1, 10824 * 1024, '/sbin/init'],
    ])
    assert.equal(out[0]!.startedAt, new Date('Nov  1 09:00:00 2026').toISOString())
    assert.equal(out[0]!.footprint.value, undefined)
    assert.match(out[0]!.footprint.missing!, /resident bytes only/)
  })
  test('footprints rank processes by footprint over RSS and never fill a missing PID from RSS', () => {
    const out = parsePs(samplePs, new Map([[1, 500 * 1024 ** 2], [812, 150 * 1024 ** 2]]))
    assert.deepEqual(out.map(p => p.pid), [1, 812, 999])
    assert.deepEqual(out[0]!.footprint, { value: 500 * 1024 ** 2, unit: 'bytes', source: 'top mem' })
    assert.deepEqual(out[1]!.footprint, { value: 150 * 1024 ** 2, unit: 'bytes', source: 'top mem' })
    assert.equal(out[2]!.footprint.value, undefined)
    assert.equal(out[2]!.footprint.source, 'top mem')
    assert.match(out[2]!.footprint.missing!, /not in top/)
  })
  test('a failed top probe marks every footprint missing with the failure reason', () => {
    const out = parsePs(samplePs, 'top: timed out after 4000 ms')
    assert.deepEqual(out.map(p => p.pid), [812, 999, 1])
    for (const p of out) assert.deepEqual(p.footprint, { missing: 'top: timed out after 4000 ms', source: 'top mem' })
  })
})

describe('the sampler on this machine', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, () => {
  test('one sample at a time, and a second one gives rates on the same boot', async () => {
    const s = hostSampler()
    const a = s.sample(), b = s.sample()
    assert.equal(a, b)
    const first = await a
    assert.equal(first.metrics.cpuBusy.missing, 'first sample: a rate needs two')
    assert.ok(first.metrics.totalRam.value! > 0)
    await new Promise(r => setTimeout(r, 300))
    const second = await s.sample()
    assert.notEqual(second, first)
    assert.equal(second.boot, first.boot)
    assert.ok(second.intervalMs >= 250, String(second.intervalMs))
    assert.equal(second.status, 'ok', JSON.stringify(Object.entries(second.metrics).filter(([, m]) => m.missing && !m.unsupported)))
    assert.ok(second.metrics.swapInRate.value! >= 0)
    assert.ok(second.processes.length > 0)
    assert.ok(second.probes.every(p => p.ok), JSON.stringify(second.probes))
    if (process.platform === 'darwin') {
      assert.ok(second.probes.some(p => p.name === 'top' && p.ok))
      assert.ok(second.processes.some(p => p.footprint.source === 'top mem' && p.footprint.value !== undefined))
    }
  })
})

describe('shared user process inventory', { skip: process.platform !== 'linux' && process.platform !== 'darwin' }, () => {
  test('userProcesses preserves non-ASCII folders while present and flags them once gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kage-café-'))
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise<void>((ok, no) => { child.once('spawn', () => ok()); child.once('error', no) })
    try {
      const live = (await userProcesses()).find(p => p.pid === child.pid)
      assert.ok(live, `missing live child ${child.pid}`)
      assert.equal(live.cwdGone, false)
      rmdirSync(dir)
      const procs = await userProcesses()
      const self = procs.find(p => p.pid === process.pid)
      const orphan = procs.find(p => p.pid === child.pid)
      assert.ok(self && !self.cwdGone)
      assert.ok(orphan, `missing orphan child ${child.pid}`)
      assert.equal(orphan.cwdGone, true)
      assert.match(orphan.command, /setInterval/)
    } finally {
      child.kill('SIGKILL')
      await new Promise(ok => child.once('close', ok))
    }
  })
})
