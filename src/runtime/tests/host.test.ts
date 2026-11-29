import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hostSampler, parsePs } from '../host.ts'

describe('ps lines become process identities', () => {
  test('pid, start time and resident bytes, largest first, with no footprint guessed from RSS', () => {
    const out = parsePs('    1 10824 Sat Oct 17 20:26:37 2026 /sbin/init\n  812 204800 Sun Nov  1 09:00:00 2026 /usr/bin/node\nbad line\n')
    assert.deepEqual(out.map(p => [p.pid, p.residentBytes, p.command]), [[812, 204800 * 1024, '/usr/bin/node'], [1, 10824 * 1024, '/sbin/init']])
    assert.equal(out[0]!.startedAt, new Date('Nov  1 09:00:00 2026').toISOString())
    assert.equal(out[0]!.footprint.value, undefined)
    assert.match(out[0]!.footprint.missing!, /resident bytes only/)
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
  })
})
