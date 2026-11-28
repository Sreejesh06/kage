import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { DB, DIR } from './home.ts'
import { parseKagelet } from '../core/kagelets/kagelet.ts'
import { clockTime } from '../core/board.ts'
import { kageletRuns, modelLine, runLine } from '../core/kagelets/view.ts'
import { kageletsDir, readKagelets } from '../runtime/kagelets/files.ts'
import { eventsOn, ledgerText } from '../runtime/ledger.ts'
import { chainLine, chainViews } from '../core/events.ts'
import { kageletMessages } from '../runtime/store.ts'
import { outputFlags, printJson } from './output.ts'

const out = outputFlags(process.argv.slice(2))
const name = out.args[0] ?? ''
const file = readKagelets(kageletsDir(DIR)).find(f => f.name === name)
if (!file) { console.error(`There is no kagelet named "${name}". kage kagelet list shows them.`); process.exit(1) }
const sp = parseKagelet(name, file.text)
if (out.json && !existsSync(DB)) { printJson({ name, runs: [] }, out.jq); process.exit(0) }
if (out.json) {
  const db = new DatabaseSync(DB, { readOnly: true })
  printJson({ name, ...'error' in sp && { error: sp.error }, runs: kageletRuns(name, 'error' in sp ? '' : sp.key, { runs: ledgerText(db, 'runs'), costs: ledgerText(db, 'costs'), reports: ledgerText(db, 'reports') }, Date.now()).slice(0, 20) }, out.jq)
  process.exit(0)
}
if ('error' in sp) console.log(`${name} does not run: ${sp.error}`)
else console.log(modelLine(sp))
if (!existsSync(DB)) { console.log('No runs yet.'); process.exit(0) }
const db = new DatabaseSync(DB, { readOnly: true })
const now = Date.now()
const runs = kageletRuns(name, 'error' in sp ? '' : sp.key, { runs: ledgerText(db, 'runs'), costs: ledgerText(db, 'costs'), reports: ledgerText(db, 'reports') }, now)
if (!runs.length) console.log('No runs yet.')
for (const r of runs.slice(0, 20)) console.log(runLine(r, now))
const grants = ledgerText(db, 'grants').split('\n').filter(l => l.split('\t')[1] === name).slice(-5)
if (grants.length) console.log(`\nGrants:\n${grants.map(l => { const [at = '', , what = '', why = ''] = l.split('\t'); return `${clockTime(Date.parse(at), now).padEnd(16)} ${what}: ${why}` }).join('\n')}`)
let chains: string[] = []
try { chains = chainViews(eventsOn(db, new Date(now).toISOString().slice(0, 10))).filter(c => c.steps.includes(name)).map(chainLine) } catch {}
for (const c of chains) console.log(`chain ${c}`)
let messages: ReturnType<typeof kageletMessages> = []
try { messages = kageletMessages(db, name) } catch {}
for (const m of messages) console.log([clockTime(m.at, now).padEnd(16), `${m.from} > ${m.to}`.padEnd(24), m.state.padEnd(10), m.why || m.text.split('\n')[0]!.slice(0, 60)].join(' '))
