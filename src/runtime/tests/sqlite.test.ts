import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { openDb, readDb } from '../sqlite.ts'

const file = () => `${mkdtempSync(`${tmpdir()}/kage-sqlite-`)}/kage.db`

describe('kage.db opens one way for writers and one way for readers', () => {
  test('a writer turns on WAL, so readers never wait on it', () => {
    const db = openDb(file())
    assert.equal(db.prepare('pragma journal_mode').get()?.journal_mode, 'wal')
  })
  test('a reader gets the rows, and the empty value for a missing file or a failed read', () => {
    const path = file()
    openDb(path).exec("create table t (v text); insert into t values ('a')")
    assert.deepEqual(readDb(path, [] as unknown[], db => db.prepare('select v from t').all().map(r => r.v)), ['a'])
    assert.deepEqual(readDb(`${path}.missing`, [], () => ['never']), [])
    assert.deepEqual(readDb(path, [], () => { throw new Error('bad row') }), [])
  })
  test('a reader cannot write', () => {
    const path = file()
    openDb(path).exec('create table t (v text)')
    assert.equal(readDb(path, 'refused', db => { db.exec("insert into t values ('a')"); return 'wrote' }), 'refused')
  })
})
