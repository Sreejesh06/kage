import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
const read = (f: string) => readFileSync(join(root, f), 'utf8')
const slug = (heading: string) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')
const headings = (f: string) => [...read(f).matchAll(/^#{1,6} (.+)$/gm)].map(m => m[1]!.trim())
const CLAUDE_MD_MAX_BYTES = 6_000

test('every relative link in the docs reaches a file, and every #anchor a heading in it', () => {
  const broken = tracked.filter(f => f.endsWith('.md')).flatMap(f => [...read(f).matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, link]) => {
    if (/^[a-z]+:/.test(link!)) return []
    const [path, anchor] = link!.split('#')
    const target = path ? normalize(join(dirname(f), path)) : f
    if (!existsSync(join(root, target))) return [`${f}: ${link}`]
    if (anchor && target.endsWith('.md') && !headings(target).some(h => slug(h) === anchor)) return [`${f}: ${link}`]
    return []
  }))
  assert.deepEqual(broken, [])
})

test('a pointer such as docs/settings.md, "Email" names a heading that page has', () => {
  const broken = tracked.filter(f => /\.(ts|md|sh)$/.test(f)).flatMap(f => [...read(f).matchAll(/(docs\/[\w/-]+\.md), "([^"$]+)"/g)].flatMap(([, page, heading]) =>
    existsSync(join(root, page!)) && headings(page!).includes(heading!) ? [] : [`${f}: ${page}, "${heading}"`]))
  assert.deepEqual(broken, [])
})

test('CLAUDE.md stays short and imports nothing, since every agent that opens the repo reads it whole', () => {
  const text = read('CLAUDE.md')
  assert.deepEqual(text.split('\n').filter(l => l.startsWith('@')), [], 'link a file instead of importing it')
  assert.ok(Buffer.byteLength(text) <= CLAUDE_MD_MAX_BYTES, `CLAUDE.md is ${Buffer.byteLength(text)} bytes, over ${CLAUDE_MD_MAX_BYTES}: link the detail from docs/`)
})
