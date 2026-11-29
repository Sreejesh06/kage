import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { promisify } from 'node:util'
import { leftoverLines, startedAt, type Container } from '../../core/leftovers.ts'
import { userProcesses } from '../../runtime/host.ts'
import type { Group } from './context.ts'

const run = (cmd: string, args: string[], timeout = 5000) => promisify(execFile)(cmd, args, { timeout, encoding: 'utf8', maxBuffer: 8 << 20 }).then(r => r.stdout, () => '')

async function containers(now: number): Promise<Container[]> {
  const podmanUsed = existsSync(userInfo().uid === 0 ? '/var/lib/containers/storage' : `${homedir()}/.local/share/containers/storage`)
  const found = await Promise.all((['docker', ...podmanUsed ? ['podman' as const] : []] as const).map(async engine => {
    const ids = (await run(engine, ['ps', '-q'])).split('\n').filter(Boolean)
    if (!ids.length) return []
    const out = await run(engine, ['inspect', '--format', '{{.Name}}\t{{.RestartCount}}\t{{.State.StartedAt}}\t{{.State.Restarting}}', ...ids])
    return out.split('\n').filter(Boolean).map(l => {
      const [name, restarts, started, restarting] = l.split('\t')
      const sec = (now - startedAt(started!)) / 1000
      return { engine, name: name!.replace(/^\//, ''), restarts: Number(restarts) || 0, startedSec: Number.isFinite(sec) ? Math.max(0, sec) : Infinity, restarting: restarting === 'true' }
    })
  }))
  return found.flat()
}

export const leftovers: Group = async () => {
  const [procs, boxes] = await Promise.all([userProcesses(), containers(Date.now())])
  return leftoverLines(procs, boxes, [process.pid, process.ppid])
}
