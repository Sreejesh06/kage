#!/usr/bin/env node
import type { HostSnapshot, Metric } from '../core/host.ts'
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

const size = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(n / 1024 ** 2)} MiB`
const shown = (m: Metric, fmt: (n: number) => string) => m.value === undefined ? `unknown (${m.missing})` : fmt(m.value)
const VERDICT: Record<HostSnapshot['pressure']['level'], string> = {
  normal: 'No pressure observed', elevated: 'Pressure observed', critical: 'Severe pressure observed', unknown: 'Not enough data to judge pressure',
}

const m = snap.metrics
const because = snap.pressure.because.length ? `: ${snap.pressure.because.join(', ')}` : ''
console.log(`${VERDICT[snap.pressure.level]} on ${snap.host}, over ${(snap.intervalMs / 1000).toFixed(1)} s${because}.${snap.status === 'ok' ? '' : ` Some readings are missing (${snap.status}).`}\n`)
console.log(`  RAM free     ${shown(m.availableRam, size)} of ${shown(m.totalRam, size)}${m.compressedRam.value ? `, ${size(m.compressedRam.value)} compressed` : ''}`)
console.log(`  Swapping     in ${shown(m.swapInRate, n => `${size(n)}/s`)}, out ${shown(m.swapOutRate, n => `${size(n)}/s`)}`)
console.log(`  Swap used    ${shown(m.swapUsed, size)} (used swap alone is not pressure)`)
console.log(`  CPU          ${shown(m.cpuBusy, n => `${Math.round(n)}% of ${m.logicalCpus.value ?? '?'} logical CPUs`)}, load ${shown(m.load1, n => n.toFixed(2))}`)
console.log(`  Disk         read ${shown(m.diskReadRate, n => `${size(n)}/s`)}, write ${shown(m.diskWriteRate, n => `${size(n)}/s`)}, ${shown(m.freeDisk, size)} free on ${snap.dataVolume}`)
console.log(`\n  Most resident memory`)
for (const p of snap.processes.slice(0, TOP_ROWS)) console.log(`  ${size(p.residentBytes).padStart(9)}  ${String(p.pid).padStart(7)}  ${p.command.slice(0, 80)}`)
for (const p of snap.probes.filter(p => !p.ok)) console.log(`\n  ${p.name} failed: ${p.error}`)
