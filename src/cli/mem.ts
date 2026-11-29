#!/usr/bin/env node
import { formatBytes, processLines, type HostSnapshot, type Metric } from '../core/host.ts'
import { hostSampler } from '../runtime/host.ts'
import { outputFlags, printJson } from './output.ts'

const OBSERVE_MS = 1000
const TOP_ROWS = 5

const out = outputFlags(process.argv.slice(2))
if (out.args.length) { console.error(`kage mem show takes --json or --jq, not ${out.args.join(' ')}`); process.exit(2) }

const sampler = hostSampler()
await sampler.sample()
await new Promise(r => setTimeout(r, OBSERVE_MS))
const snap = await sampler.sample()
if (out.json) { printJson(snap, out.jq); process.exit(0) }

const shown = (m: Metric, fmt: (n: number) => string) => m.value === undefined ? `unknown (${m.missing})` : fmt(m.value)
const VERDICT: Record<HostSnapshot['pressure']['level'], string> = {
  normal: 'No pressure observed', elevated: 'Pressure observed', critical: 'Severe pressure observed', unknown: 'Not enough data to judge pressure',
}

const m = snap.metrics
const because = snap.pressure.because.length ? `: ${snap.pressure.because.join(', ')}` : ''
console.log(`${VERDICT[snap.pressure.level]} on ${snap.host}, over ${(snap.intervalMs / 1000).toFixed(1)} s${because}.${snap.status === 'ok' ? '' : ` Some readings are missing (${snap.status}).`}\n`)
console.log(`  RAM free     ${shown(m.availableRam, formatBytes)} of ${shown(m.totalRam, formatBytes)}${m.compressedRam.value ? `, ${formatBytes(m.compressedRam.value)} compressed` : ''}`)
console.log(`  Swapping     in ${shown(m.swapInRate, n => `${formatBytes(n)}/s`)}, out ${shown(m.swapOutRate, n => `${formatBytes(n)}/s`)}`)
console.log(`  Swap used    ${shown(m.swapUsed, formatBytes)} (used swap alone is not pressure)`)
console.log(`  CPU          ${shown(m.cpuBusy, n => `${Math.round(n)}% of ${m.logicalCpus.value ?? '?'} logical CPUs`)}, load ${shown(m.load1, n => n.toFixed(2))}`)
console.log(`  Disk         read ${shown(m.diskReadRate, n => `${formatBytes(n)}/s`)}, write ${shown(m.diskWriteRate, n => `${formatBytes(n)}/s`)}, ${shown(m.freeDisk, formatBytes)} free on ${snap.dataVolume}`)
const procTable = processLines(snap.processes, TOP_ROWS)
if (procTable.length) console.log(`\n${procTable.join('\n')}`)
for (const p of snap.probes.filter(p => !p.ok)) console.log(`\n  ${p.name} failed: ${p.error}`)
