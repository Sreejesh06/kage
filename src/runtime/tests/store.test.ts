import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { kageletMessages, openStore, schedulesIn } from '../store.ts'

const DM = 'DBOT00001'

describe('the store', () => {
  test('a conversation is saved once by key, with its place, and its last activity moves forward', () => {
    const s = openStore(':memory:')
    const c = { connector: 'slack', chat: 'C1', thread: '5.5', kind: 'channel' } as const
    s.seen('C1:5.5', c, '#general', 100)
    s.seen('C1:5.5', c, '#general-renamed', 200)
    assert.deepEqual(s.conversation('C1:5.5'), { key: 'C1:5.5', conversation: c, place: '#general-renamed', firstSeen: 100, lastSeen: 200 })
    s.seen('C1:5.5', c, '#general-renamed', 150)
    assert.equal(s.conversation('C1:5.5')!.lastSeen, 200)
  })
  test('each conversation keeps its session id for good, and a restart reads them all back', () => {
    const path = `${process.env.TMPDIR ?? '/tmp'}/kage-store-${process.pid}-${Date.now()}.db`
    const a = openStore(path)
    a.saveSessions({ 'C1:5.5': 'id-1', dm: 'id-2' })
    a.saveSessions({ 'C1:5.5': 'id-1', dm: 'id-2', 'mail:<r@x>': 'id-3' })
    a.close()
    assert.deepEqual(openStore(path).sessions(), { 'C1:5.5': 'id-1', dm: 'id-2', 'mail:<r@x>': 'id-3' })
  })
  test('a session whose transcript is gone can be forgotten', () => {
    const s = openStore(':memory:')
    s.saveSessions({ a: '1', b: '2' })
    s.forget('a')
    assert.deepEqual(s.sessions(), { b: '2' })
  })
  test('threads.json from before the store is imported once, keys and session ids unchanged', () => {
    const s = openStore(':memory:')
    const old = { 'C1:5.5': 'id-1', dm: 'id-2', 'mail:<r@x>': 'id-3', 'wa:91@c.us': 'id-4', 'C1:5.5#side-6.6': 'id-5', junk: 'id-6' }
    const r = s.importThreads(old, DM, 50)
    assert.deepEqual(r, { imported: 5, skipped: ['junk'] })
    assert.deepEqual(s.sessions(), { 'C1:5.5': 'id-1', dm: 'id-2', 'mail:<r@x>': 'id-3', 'wa:91@c.us': 'id-4', 'C1:5.5#side-6.6': 'id-5' })
    assert.equal(s.conversation('dm')?.conversation.chat, DM)
    assert.equal(s.conversation('wa:91@c.us')?.conversation.connector, 'whatsapp')
    s.saveSessions({ ...s.sessions(), 'C1:5.5': 'id-new' })
    s.importThreads(old, DM, 60)
    assert.equal(s.sessions()['C1:5.5'], 'id-new')
  })
  test('schedules are kept per thread, marked when they fire, and removed only from their own thread', () => {
    const s = openStore(':memory:')
    const job = { id: 'j1', key: 'C1:5.5', cron: '*/15 * * * *', prompt: 'check', recurring: true, fromOwner: false, created: 10, lastFired: 0 }
    s.addSchedule(job)
    s.addSchedule({ ...job, id: 'j2', key: 'C2:1.1' })
    s.fired('j1', 99)
    assert.deepEqual(s.schedules().find(x => x.id === 'j1'), { ...job, lastFired: 99 })
    assert.equal(s.removeSchedule('j2', 'C1:5.5'), false)
    assert.equal(s.removeSchedule('j2', 'C2:1.1'), true)
    assert.deepEqual(s.schedules().map(x => x.id), ['j1'])
  })
})

test('a thread keeps its owner trust across a restart', () => {
  const s = openStore(':memory:')
  assert.equal(s.trust('C1:5.5'), undefined)
  s.setTrust('C1:5.5', true)
  assert.equal(s.trust('C1:5.5'), true)
  s.setTrust('C1:5.5', false)
  assert.equal(s.trust('C1:5.5'), false)
  s.noteTask('C1:5.5', true, false)
  assert.equal(s.trust('C1:5.5'), false)
  s.noteTask('new', true, false)
  assert.equal(s.trust('new'), true)
  s.noteTask('old', true, true)
  assert.equal(s.trust('old'), false)
})

test('imported threads keep their key as the name until a lookup names them', () => {
  const s = openStore(':memory:')
  s.importThreads({ 'C1:5.5': 'id1' }, 'DBOT00001', 0)
  s.seen('C2:1.1', { connector: 'slack', chat: 'C2', thread: '1.1', kind: 'channel' }, '#two', 0)
  assert.deepEqual(s.unnamed(), [{ key: 'C1:5.5', chat: 'C1' }])
  s.name('C1:5.5', '#ops')
  assert.deepEqual(s.unnamed(), [])
  assert.equal(s.conversation('C1:5.5')!.place, '#ops')
})

describe('the inbox: every message the hub hears, written before it is acknowledged', () => {
  test('a source id is taken once: a redelivery after a restart is a duplicate', () => {
    const path = `${process.env.TMPDIR ?? '/tmp'}/kage-inbox-${process.pid}-${Date.now()}.db`
    const a = openStore(path)
    assert.equal(a.take('slack:C1:5.5', 'slack', '{"ts":"5.5"}', 100), true)
    assert.equal(a.take('slack:C1:5.5', 'slack', '{"ts":"5.5"}', 101), false)
    a.close()
    assert.equal(openStore(path).take('slack:C1:5.5', 'slack', '{"ts":"5.5"}', 200), false)
  })
  test('a message taken but never handled comes back on the next start, once handled it does not', () => {
    const s = openStore(':memory:')
    s.take('slack:C1:1.1', 'slack', 'one', 100)
    s.take('github:abc', 'github', 'two', 110)
    s.take('slack:C1:2.2', 'slack', 'three', 120)
    s.handled('slack:C1:1.1')
    assert.deepEqual(s.unhandled(0), [{ source: 'github:abc', connector: 'github', payload: 'two', at: 110 }, { source: 'slack:C1:2.2', connector: 'slack', payload: 'three', at: 120 }])
  })
  test('a delivered message keeps its text until its turn ends, and a restart in between does not run it again', () => {
    const s = openStore(':memory:')
    s.take('slack:C1:1.1', 'slack', 'one', 100)
    assert.equal(s.delivered('slack:C1:1.1'), true)
    assert.equal(s.delivered('slack:C1:404'), false)
    assert.deepEqual(s.unhandled(0), [])
    assert.equal(s.has('slack:C1:1.1'), true)
  })
  test('a held message stays with its reset time, is never let go for its age, and replays after release', () => {
    const s = openStore(':memory:')
    s.take('slack:C1:1.1', 'slack', 'one', 100)
    s.take('slack:C1:2.2', 'slack', 'two', 90)
    s.delivered('slack:C1:1.1')
    assert.equal(s.hold('slack:C1:1.1', 5000), true)
    assert.equal(s.hold('slack:C1:2.2', 5000), true)
    assert.equal(s.hold('slack:C1:404', 5000), false)
    s.take('slack:C1:3.3', 'slack', 'three', 80)
    s.handled('slack:C1:3.3')
    assert.equal(s.hold('slack:C1:3.3', 5000), false)
    assert.equal(s.delivered('slack:C1:3.3'), false)
    assert.deepEqual(s.unhandled(1e9), [])
    assert.deepEqual(s.held(), [{ source: 'slack:C1:2.2', connector: 'slack', payload: 'two', at: 90, until: 5000 }, { source: 'slack:C1:1.1', connector: 'slack', payload: 'one', at: 100, until: 5000 }])
    s.release('slack:C1:1.1')
    assert.deepEqual(s.held().map(r => r.source), ['slack:C1:2.2'])
    assert.deepEqual(s.unhandled(0).map(r => r.source), ['slack:C1:1.1'])
    s.handled('slack:C1:2.2')
    assert.deepEqual(s.held(), [])
  })
  test('a store made before the pause columns existed gains them, and keeps its rows', () => {
    const path = `${process.env.TMPDIR ?? '/tmp'}/kage-inbox-old-${process.pid}-${Date.now()}.db`
    const old = new DatabaseSync(path)
    old.exec("create table inbox (source text primary key, connector text not null, at integer not null, payload text); insert into inbox values ('slack:C1:1.1', 'slack', 100, 'one')")
    old.close()
    const s = openStore(path)
    assert.equal(s.delivered('slack:C1:1.1'), true)
    assert.equal(s.hold('slack:C1:1.1', 5000), true)
    assert.deepEqual(s.held().map(r => r.payload), ['one'])
    s.close()
    assert.deepEqual(openStore(path).held().map(r => r.until), [5000])
  })
  test('a message too old to replay is marked handled instead, so it never comes back', () => {
    const s = openStore(':memory:')
    s.take('slack:C1:1.1', 'slack', 'old', 100)
    s.take('slack:C1:2.2', 'slack', 'new', 500)
    assert.deepEqual(s.unhandled(300).map(r => r.source), ['slack:C1:2.2'])
    assert.deepEqual(s.unhandled(0).map(r => r.source), ['slack:C1:2.2'])
  })
  test('a handled message keeps only its source id: other people\'s text does not stay in the store', () => {
    const path = `${process.env.TMPDIR ?? '/tmp'}/kage-inbox-text-${process.pid}-${Date.now()}.db`
    const s = openStore(path)
    s.take('slack:C1:1.1', 'slack', 'secret text', 100)
    s.handled('slack:C1:1.1')
    assert.equal(s.take('slack:C1:1.1', 'slack', 'secret text', 101), false)
    s.close()
    const raw = new DatabaseSync(path, { readOnly: true })
    assert.deepEqual({ ...raw.prepare('select count(*) n from inbox where payload is not null').get() }, { n: 0 })
  })
  test('an id recorded with no payload catches repeats and is never replayed (SQS holds the mail itself)', () => {
    const s = openStore(':memory:')
    assert.equal(s.has('mail:<a@x>'), false)
    assert.equal(s.take('mail:<a@x>', 'mail', null, 100), true)
    assert.equal(s.has('mail:<a@x>'), true)
    assert.equal(s.take('mail:<a@x>', 'mail', null, 101), false)
    assert.deepEqual(s.unhandled(0), [])
  })
  test('source ids older than the keep window are dropped', () => {
    const s = openStore(':memory:')
    s.take('a', 'slack', 'x', 100); s.handled('a')
    s.take('b', 'slack', 'y', 900); s.handled('b')
    s.prune(500)
    assert.equal(s.take('a', 'slack', 'x', 1000), true)
    assert.equal(s.take('b', 'slack', 'y', 1000), false)
  })
})

describe('saved state: what a connector keeps across a restart (AFK, GitHub and mail threads)', () => {
  const tmp = () => mkdtempSync(`${tmpdir()}/kage-state-`)
  test('a saved value reads back after a restart, and undefined removes it', () => {
    const path = `${tmp()}/kage.db`
    const a = openStore(path)
    assert.equal(a.load('afk'), undefined)
    a.save('afk', { until: 5, watch: { 'C1:5.5': 1 } })
    a.close()
    const b = openStore(path)
    assert.deepEqual(b.load('afk'), { until: 5, watch: { 'C1:5.5': 1 } })
    b.save('afk', undefined)
    assert.equal(b.load('afk'), undefined)
  })
})

describe('kagelet messages (#93): stored before delivery, one row per messageId', () => {
  const m = (id: string, to = 'edit') => ({ messageId: id, contextId: 'c1', taskId: 't1', from: 'make', to, role: 'agent' as const, parts: [{ kind: 'text' as const, text: 'the cut' }], hops: 1 })
  test('a messageId is stored once; its state moves on, and its text goes once it is read or failed', () => {
    const dir = mkdtempSync(`${tmpdir()}/kage-store-`)
    const s = openStore(`${dir}/kage.db`)
    assert.equal(s.putMessage(m('m1'), 1000), true)
    assert.equal(s.putMessage(m('m1'), 2000), false)
    s.putMessage(m('m2', 'upload'), 1500)
    assert.deepEqual(s.unread().map(u => [u.message.messageId, u.state, u.at]), [['m1', 'queued', 1000], ['m2', 'queued', 1500]])
    s.messageState('m1', 'delivered')
    s.messageState('m2', 'failed', 'upload is paused')
    assert.deepEqual(s.unread().map(u => [u.message.messageId, u.state]), [['m1', 'delivered']])
    s.messageState('m1', 'read')
    assert.deepEqual(s.unread(), [])
    const ro = new DatabaseSync(`${dir}/kage.db`, { readOnly: true })
    assert.deepEqual(kageletMessages(ro, 'make').map(r => [r.from, r.to, r.state, r.why, r.text]), [['make', 'upload', 'failed', 'upload is paused', ''], ['make', 'edit', 'read', '', '']])
    assert.deepEqual(kageletMessages(ro, 'upload').length, 1)
  })
})

test('the relay allow list is kept by key, and a thread passes when trusted or listed', () => {
  const s = openStore(':memory:')
  assert.deepEqual(s.relayAllowed(), [])
  assert.equal(s.relayOk('C1:5.5'), false)
  s.setRelayAllow('C1:5.5', true)
  s.setRelayAllow('C1:5.5', true)
  s.setTrust('C1:5.5', false)
  assert.deepEqual(s.relayAllowed(), ['C1:5.5'])
  assert.equal(s.relayOk('C1:5.5'), true)
  assert.equal(s.relayOk('C1:5.5#side-x'), false)
  s.setTrust('C2:5.5', true)
  assert.equal(s.relayOk('C2:5.5'), true)
  s.setRelayAllow('C1:5.5', false)
  assert.equal(s.relayOk('C1:5.5'), false)
  assert.deepEqual(s.relayAllowed(), [])
})

test('a listed teammate thread lets its job lanes use the relay, never its kagelets or other side sessions', () => {
  const s = openStore(':memory:')
  s.setTrust('C1:5.5', false)
  s.setRelayAllow('C1:5.5', true)
  assert.equal(s.relayOk('C1:5.5#side-job-j1'), true)
  assert.equal(s.relayOk('C1:5.5#side-kagelet-mon'), false)
  assert.equal(s.relayOk('C1:5.5#side-x'), false)
  assert.equal(s.relayOk('C2:5.5#side-job-j1'), false)
  s.setRelayAllow('C1:5.5', false)
  assert.equal(s.relayOk('C1:5.5#side-job-j1'), false)
})

test('a listed channel lets each of its threads and their job lanes use the relay, and nothing outside it', () => {
  const s = openStore(':memory:')
  s.setRelayAllow('CTEST1', true)
  assert.deepEqual(s.relayAllowed(), ['CTEST1'])
  assert.equal(s.relayOk('CTEST1:5.5'), true)
  assert.equal(s.relayOk('CTEST1:7.7#side-job-j1'), true)
  assert.equal(s.relayOk('CTEST1:5.5#side-kagelet-mon'), false)
  assert.equal(s.relayOk('CTEST1:5.5#side-x'), false)
  assert.equal(s.relayOk('CTEST12:5.5'), false)
  assert.equal(s.relayOk('CTEST2:5.5'), false)
  assert.equal(s.relayOk('dm'), false)
  s.setRelayAllow('DTEST1', true)
  assert.equal(s.relayOk('DTEST1:5.5'), false)
  s.setRelayAllow('CTEST1', false)
  assert.equal(s.relayOk('CTEST1:5.5'), false)
})

test('a channel lists only its own Slack channel threads, never their lanes or a group DM', () => {
  const s = openStore(':memory:')
  const at = (chat: string, thread: string, kind: 'channel' | 'group' = 'channel') => ({ connector: 'slack' as const, chat, thread, kind })
  s.seen('CTEST1:2.2', at('CTEST1', '2.2'), '#sales', 1)
  s.seen('CTEST1:1.1', at('CTEST1', '1.1'), '#sales', 1)
  s.seen('CTEST1:1.1#side-job-j1', at('CTEST1', '1.1'), '#sales', 1)
  s.seen('CTEST2:1.1', at('CTEST2', '1.1'), '#other', 1)
  s.seen('GTEST1:1.1', at('GTEST1', '1.1', 'group'), 'group DM', 1)
  s.seen('CTEST3:1.1', { connector: 'whatsapp', chat: 'CTEST3', kind: 'channel' } as never, 'chat', 1)
  assert.deepEqual(s.threadsIn('CTEST1'), ['CTEST1:1.1', 'CTEST1:2.2'])
  assert.deepEqual(s.threadsIn('GTEST1'), [])
  assert.deepEqual(s.threadsIn('CTEST3'), [])
  assert.deepEqual(s.threadsIn('CTEST9'), [])
})

test('a lane has its thread\'s trust: a thread that loses it takes its lanes\' with it, and a run adds nothing of its own', () => {
  const s = openStore(':memory:')
  const lane = 'C1:5.5#side-job-j1'
  s.noteTask('C1:5.5', true, false)
  assert.equal(s.trust(lane), true)
  assert.equal(s.relayOk(lane), true)
  s.noteTask(lane, false, false)
  assert.equal(s.trust('C1:5.5'), true)
  s.noteTask('C1:5.5', false, false)
  assert.equal(s.trust(lane), false)
  assert.equal(s.relayOk(lane), false)
})

test('a pane reads its thread\'s schedules from its lane key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kage-sched-'))
  const s = openStore(join(dir, 'kage.db'))
  s.addSchedule({ id: 'j1', key: 'C1:5.5', cron: '* * * * *', prompt: 'p', recurring: true, fromOwner: false, created: 1, lastFired: 0 })
  assert.deepEqual(schedulesIn(join(dir, 'kage.db'), 'C1:5.5#side-job-j1').map(x => x.id), ['j1'])
})

test('a store made before schedules had a lane opens, adds the column once, and reads old rows as thread runs', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kage-mig-')), 'kage.db')
  const raw = new DatabaseSync(file)
  raw.exec("create table schedules (id text primary key, key text not null, cron text not null, prompt text not null, recurring integer not null, from_owner integer not null, created integer not null, last_fired integer not null default 0, ends integer)")
  raw.exec("insert into schedules values ('old', 'C1:5.5', '* * * * *', 'p', 1, 0, 1, 0, null)")
  raw.close()
  openStore(file).close()
  const s = openStore(file)
  assert.equal(s.schedules()[0]!.lane, undefined)
  s.addSchedule({ id: 'new', key: 'C1:5.5', cron: '* * * * *', prompt: 'p', recurring: true, fromOwner: false, created: 2, lastFired: 0, lane: true })
  assert.equal(s.schedules().find(x => x.id === 'new')!.lane, true)
})

test('a schedule keeps its trigger, and a job\'s state is saved per schedule and goes with it', () => {
  const s = openStore(':memory:')
  const probe = { command: 'df -h /', pins: {}, ignore: ['^ts='], reads: [], writes: [] }
  s.addSchedule({ id: 'p1', key: 'C1:5.5', cron: '*/5 * * * *', prompt: 'p', recurring: true, fromOwner: true, created: 1, lastFired: 0, lane: true, trigger: { kind: 'probe', probe } })
  s.addSchedule({ id: 'c1', key: 'C1:5.5', cron: '@channel', prompt: 'p', recurring: true, fromOwner: true, created: 2, lastFired: 0, trigger: { kind: 'channel', channel: 'CALARM', match: 'ALARM', bots: true } })
  s.addSchedule({ id: 'plain', key: 'C1:5.5', cron: '0 9 * * *', prompt: 'p', recurring: true, fromOwner: true, created: 3, lastFired: 0 })
  const byId = Object.fromEntries(s.schedules().map(x => [x.id, x]))
  assert.deepEqual(byId.p1!.trigger, { kind: 'probe', probe })
  assert.deepEqual(byId.c1!.trigger, { kind: 'channel', channel: 'CALARM', match: 'ALARM', bots: true })
  assert.equal(byId.plain!.trigger, undefined)
  assert.deepEqual(s.jobState('p1'), { fails: 0 })
  s.setJobState('p1', { fp: 'abc', last: 'out', fails: 2, refused: '/x' })
  assert.deepEqual(s.jobState('p1'), { fp: 'abc', last: 'out', fails: 2, refused: '/x' })
  s.removeSchedule('p1')
  assert.deepEqual(s.jobState('p1'), { fails: 0 })
})

test('a store from before triggers opens twice, adds both columns once, and reads old rows with no trigger', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kage-mig-')), 'kage.db')
  const raw = new DatabaseSync(file)
  raw.exec("create table schedules (id text primary key, key text not null, cron text not null, prompt text not null, recurring integer not null, from_owner integer not null, created integer not null, last_fired integer not null default 0, ends integer, lane integer)")
  raw.exec("insert into schedules values ('old', 'C1:5.5', '* * * * *', 'p', 1, 0, 1, 0, null, null)")
  raw.close()
  openStore(file).close()
  const s = openStore(file)
  assert.equal(s.schedules()[0]!.trigger, undefined)
  assert.deepEqual(s.jobState('old'), { fails: 0 })
})

test('opening the store waits while the old hub flushes its log on exit, instead of failing the new hub start', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'kage-lock-')), 'kage.db')
  openStore(path).close()
  const { spawn } = await import('node:child_process')
  const old = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(${JSON.stringify(path)}); d.exec('pragma wal_autocheckpoint = 0; create table if not exists big (x)'); d.exec('begin'); const s = d.prepare('insert into big values (?)'); for (let i = 0; i < 60000; i++) s.run('x'.repeat(200)); d.exec('commit'); console.log('closing'); d.close()`])
  await new Promise(r => old.stdout.once('data', r))
  const until = Date.now() + 1500
  while (Date.now() < until) assert.doesNotThrow(() => openStore(path).close())
  await new Promise(r => old.once('exit', r))
})
