#!/usr/bin/env node
import { tilde, type Config } from '../core/config.ts'
import { SECRETS } from '../core/secret-prompt.ts'
import { slackTransport } from '../core/slack-transport.ts'
import { ENV_FILE } from './home.ts'
import { readSettings, setKey, updateConfig, updateSecrets } from '../runtime/config-files.ts'
import { readFileSync } from 'node:fs'
import { keyHelp, settingDocs, settingsOverview } from '../core/setting-docs.ts'
import { outputFlags, printJson } from './output.ts'
import { SLACK_API } from '../runtime/config-files.ts'

const die = (msg: string): never => { console.error(msg); process.exit(1) }
const [cmd = '', key = '', ...rest] = process.argv.slice(2)
const walk = (o: unknown, path: string) => path.split('.').reduce<any>((x, k) => x?.[k], o)

if (cmd === 'has') {
  let s
  try { s = readSettings(ENV_FILE) } catch { process.exit(1) }
  const v = key.startsWith('secrets.') ? walk(s.secrets, key.slice(8)) : walk(s.config, key)
  process.exit(v === undefined || v === null || v === '' ? 1 : 0)
} else if (cmd === 'check-slack') {
  let token: string | undefined
  try { token = walk(readSettings(ENV_FILE).secrets, `slack.${key}`) } catch {}
  if (!token) die('not set')
  const r = await fetch(`${SLACK_API}/${key === 'app' ? 'apps.connections.open' : 'auth.test'}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).then(x => x.json() as Promise<{ ok: boolean; error?: string }>).catch(() => ({ ok: false, error: 'no answer from Slack' }))
  if (!r.ok) die(`Slack says: ${r.error}`)
  console.log('ok')
} else if (cmd === 'get') {
  if (key === 'secrets' || key.startsWith('secrets.')) process.exit(0)
  let s
  try { s = readSettings(ENV_FILE) } catch { process.exit(0) }
  const v = walk(s.config, key)
  if (v === undefined || v === null) process.exit(0)
  console.log(key === 'harness.cwd' ? tilde(String(v), process.env.HOME!) : Array.isArray(v) && v.every(x => typeof x === 'string') ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v))
} else if (cmd === 'set') {
  const docs = settingDocs(readFileSync(new URL('../../docs/settings.md', import.meta.url), 'utf8'))
  let config: unknown = {}
  try { config = readSettings(ENV_FILE).config } catch {}
  if (!key) { console.log(settingsOverview(docs, k => walk(config, k)).join('\n')); process.exit(0) }
  if (!rest.length) { const help = keyHelp(docs, key, walk(config, key)); console.log(help.join('\n')); process.exit(help.length > 1 ? 0 : 1) }
  if (rest.length !== 1) die(`Usage: kage config set ${key} <value>. A value with spaces goes in quotes, and a list is JSON.`)
  const value = rest[0]!
  let parsed: unknown = value
  try { parsed = JSON.parse(value) } catch {}
  try {
    setKey(ENV_FILE, key, parsed)
  } catch (e) { die([`Not changed: ${(e as Error).message.replace(/^config\.json: /, '')}`, ...docs.some(d => d.key === key) ? [] : keyHelp(docs, key, undefined)].join('\n')) }
  console.log(`Set ${key}. The people lists apply at once. Any other key applies by itself once every session is quiet (or run kage restart).`)
} else if (cmd === 'show') {
  const out = outputFlags([key, ...rest].filter(Boolean)), [one] = out.args
  const docs = settingDocs(readFileSync(new URL('../../docs/settings.md', import.meta.url), 'utf8'))
  let config: unknown = {}
  try { config = readSettings(ENV_FILE).config } catch {}
  if (!out.json) {
    const help = one ? keyHelp(docs, one, walk(config, one)) : settingsOverview(docs, k => walk(config, k))
    console.log(help.join('\n'))
    process.exit(!one || help.length > 1 ? 0 : 1)
  }
  const rows = docs.map(d => ({ key: d.key, section: d.section, value: walk(config, d.key) ?? null, default: d.default, text: d.effect }))
  if (!one) printJson(rows, out.jq)
  else {
    const row = rows.find(r => r.key === one)
    if (!row) die(keyHelp(docs, one, undefined).join('\n'))
    const { section: _, ...shown } = row!
    printJson(shown, out.jq)
  }
} else if (cmd === 'save') {
  const words = (await new Promise<string>(res => { let t = ''; process.stdin.on('data', d => t += d).on('end', () => res(t)) })).split(/\s+/).filter(Boolean)
  const [app, user, bot] = ['xapp-', 'xoxp-', 'xoxb-'].map(p => words.find(w => w.startsWith(p)))
  const signing = words.find(w => SECRETS.signing.shape.pattern.test(w))
  let config: Config = { version: 1 }
  try { config = readSettings(ENV_FILE).config } catch {}
  updateSecrets(ENV_FILE, s => {
    const slack = { ...s.slack, ...user && { user }, ...bot && { bot }, ...app && { app }, ...signing && { signing } }
    const http = slackTransport({ config, secrets: { slack: { signing: slack.signing ? 'saved' : undefined } } }) === 'http'
    if (!user || !bot || !(http ? signing : app)) die(http ? 'Slack is set to HTTP: need the signing secret (32 characters, 0-9 and a-f), xoxp-... and xoxb-... on stdin' : 'Need all three tokens on stdin: xapp-..., xoxp-..., xoxb-...')
    return { ...s, slack }
  })
  updateConfig(ENV_FILE, c => ({ ...c, name: key || c.name }))
} else if (cmd === 'transport') {
  let now: ReturnType<typeof readSettings> | undefined
  try { now = readSettings(ENV_FILE) } catch {}
  console.log(now ? slackTransport(now) : 'socket')
} else if (cmd === 'save-claude') {
  const token = (await new Promise<string>(res => { let t = ''; process.stdin.on('data', d => t += d).on('end', () => res(t)) })).trim()
  if (!/^sk-ant-oat\S+$/.test(token)) die('Not a Claude login token: run claude setup-token and paste the sk-ant-oat... line it prints.')
  updateSecrets(ENV_FILE, s => ({ ...s, claudeToken: token }))
} else die('Usage: config.ts get <key> | has <key> | check-slack <app|user|bot> | set <key> <value> | save <name> | save-claude | transport')
