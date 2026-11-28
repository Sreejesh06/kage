#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs'
import { DB, HUB_LOG, TRANSCRIPTS as PROJECT } from './home.ts'
import { DatabaseSync } from 'node:sqlite'
import { slackLinkKey } from '../core/conversations.ts'
import { stepTime, transcriptSteps, type Step } from '../core/transcript.ts'
import { spokenStep } from '../core/voice.ts'
import { voice } from './voice.ts'
import { newLines } from '../runtime/transcript-tail.ts'

const args = process.argv.slice(2)
const only = args.find(a => !a.startsWith('--'))
const onlyReplies = args.includes('--replies')
const hubLog = args.includes('--hub') ? HUB_LOG : undefined
if (!existsSync(DB)) { console.error(`No ${DB} yet: start Kage first.`); process.exit(1) }
const db = new DatabaseSync(DB, { readOnly: true })
const threads = db.prepare('select s.key, s.claude_id as id, coalesce(c.place, s.key) as place from sessions s left join conversations c using (key)')
const linked = only && slackLinkKey(only)
const followed = (t: { key: string; place: string }) => !only || t.key === only || t.key === linked || t.place.toLowerCase() === only.toLowerCase()
if (only && !(threads.all() as { key: string; place: string }[]).some(followed)) { console.error(`No thread is "${only}". Give its full place or its key, as kage thread list shows them.`); process.exit(1) }

const RECENT = 30 * 60_000
const offsets = new Map<string, number>()
const time = (t = Date.now()) => new Date(t).toTimeString().slice(0, 8)
let lastPlace = ''
function print(at: number, place: string, step: Step) {
  if (place !== lastPlace) console.log(`\n${place}`)
  lastPlace = place
  const { text, tone } = spokenStep(step)
  console.log(`  ${voice.dim(time(at))}  ${tone === 'work' ? voice.work(text) : tone === 'you' ? voice.needsYou(text) : tone === 'quiet' ? voice.dim(text) : text}`)
}

if (!existsSync(PROJECT)) console.error(`No transcripts in ${PROJECT}. If the hub runs in another folder, set harness.cwd to it (kage config set harness.cwd <folder>).`)

function hubLines(first: boolean) {
  if (!hubLog) return
  if (!offsets.has(hubLog)) { let size = 0; try { size = statSync(hubLog).size } catch {} ; offsets.set(hubLog, first ? Math.max(0, size - 4_000) : 0) }
  const r = newLines(hubLog, offsets.get(hubLog)!)
  offsets.set(hubLog, r.offset)
  for (const raw of first ? r.lines.slice(-20) : r.lines) {
    const m = /^(\S+Z) (?:\[kage\] )?(.*)$/.exec(raw)
    print(m ? Date.parse(m[1]!) || Date.now() : Date.now(), 'Kage itself', { kind: 'says', text: m ? m[2]! : raw })
  }
}

function scan(first: boolean) {
  hubLines(first)
  let all: { key: string; id: string; place: string }[]
  try { all = threads.all() as typeof all } catch { return }
  for (const t of all) {
    if (!followed(t)) continue
    const file = `${PROJECT}/${t.id}.jsonl`
    if (!offsets.has(file)) {
      let size = 0, mtime = 0
      try { ({ size, mtimeMs: mtime } = statSync(file)) } catch {}
      offsets.set(file, !first ? 0 : Date.now() - mtime < RECENT ? Math.max(0, size - 64_000) : size)
    }
    const r = newLines(file, offsets.get(file)!)
    offsets.set(file, r.offset)
    let steps = r.lines.flatMap(raw => {
      const at = stepTime(raw) ?? Date.now()
      return transcriptSteps(raw).filter(step => !onlyReplies || step.kind === 'reply').map(step => ({ at, step }))
    })
    if (first) steps = steps.slice(-5)
    for (const { at, step } of steps) print(at, t.place, step)
  }
}

console.log(`\n${voice.says(`Here's what I'm doing${only ? ` in ${only}` : ''}, live.`)} ${voice.dim('Ctrl-C to stop.')}`)
scan(true)
setInterval(() => scan(false), 1000)
