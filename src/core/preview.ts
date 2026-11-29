type Input = Record<string, unknown>

const diff = (old: unknown, now: unknown) => [
  ...String(old ?? '').split('\n').map(l => `- ${l}`),
  ...String(now ?? '').split('\n').map(l => `+ ${l}`),
].join('\n')

const field = ([k, v]: [string, unknown]) =>
  typeof v === 'string' ? `${k}: ${v.replaceAll('\n', '\n  ')}` : `${k}: ${JSON.stringify(v)}`
const plain = (v: unknown): v is Input => !!v && typeof v === 'object' && !Array.isArray(v)

export function approvalPreview(tool: string, input: Input): string {
  if (tool === 'Bash') return String(input.command ?? '')
  if (tool === 'Edit') return `${input.file_path}\n${diff(input.old_string, input.new_string)}`
  if (tool === 'MultiEdit') {
    const edits = (input.edits ?? []) as Input[]
    return `${input.file_path}\n${edits.map(e => diff(e.old_string, e.new_string)).join('\n\n')}`
  }
  if (tool === 'Write') return `${input.file_path}\n${input.content ?? ''}`
  if ((tool === 'schedule' || tool === 'mcp__kage__schedule') && plain(input.probe)) {
    const { command, ...probeRest } = input.probe, { probe: _, ...rest } = input
    return [field(['command', command ?? '']), ...Object.entries(probeRest).map(field), ...Object.entries(rest).map(field)].join('\n')
  }
  return Object.entries(input).map(field).join('\n')
}
