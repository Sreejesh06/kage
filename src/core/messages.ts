const cut = (e: unknown) => String(e).slice(0, 120)

const lines = {
  holdsLifted: (kagelet: string, n: number) => n ? `Lifted ${n} deny ${n === 1 ? 'hold' : 'holds'} on ${kagelet}. It may ask about those steps again.` : `${kagelet} has no deny holds.`,
  emailHeld: (to: string[], reason: string, body: string) => `Held an email reply to ${to.join(', ')} (${reason}). Send it yourself if it is fine:\n${body}`,
  emailReplyFailed: (place: string, e: unknown) => `Email reply failed for ${place}: ${e}`,
  whatsappHeld: (to: string, reason: string, text: string) => `Held a WhatsApp message to ${to} (${reason}). Send it yourself if it is fine:\n${text}`,
  githubOverCap: (perHour: number, latest: string) => `GitHub sent more than ${perHour} events this hour, so I am skipping them until the hour is up. Latest: ${latest}.`,
  githubCommentFailed: (thread: string, e: unknown) => `Kage could not post on ${thread} (${cut(e)}). The fix session's report is in kage logs.`,
  githubNoThread: (thread: string, url: string) => `A GitHub event for ${thread} could not open its thread here: ${url || 'no link'}`,
  githubNeedsPerson: (why: string, url: string) => `${why.replace(/\.$/, '')}. Kage did not approve it, so a person reviews it: ${url || 'no link'}`,
  githubSweepNeedsPerson: (found: string[]) => `Kage checked the open pull requests, and ${found.length} need a person:\n${found.slice(0, 10).map(f => `• ${f}`).join('\n')}${found.length > 10 ? `\n• and ${found.length - 10} more, each with a Kage policy check that says why` : ''}`,
  githubMergeRefused: (pr: string, why: string, url: string) => `Kage approved release ${pr} but could not merge it: ${why}. Merge it by hand: ${url || 'no link'}`,
  githubChecksDenied: () => 'Kage approves pull requests, but GitHub refused its Kage policy check, so agents cannot read why a pull request waits. Give the GitHub App Checks: Read and write, then accept the new permission on each org.',
  githubBadPolicy: (error: string) => `Kage approves nothing under a broken policy file until it is fixed: ${error}`,
  githubStillFailing: (prs: string[], e: unknown) => `GitHub kept failing for 15 minutes (${cut(e)}), so Kage has not approved ${prs.join(', ')}. The next push or finished check tries again.`,
  githubFixSpent: (login: string, tries: number) => `@${login} Kage tried ${tries} fixes and this pull request is still stuck, so Kage stopped. It needs you.`,
  githubFailed: (e: unknown) => `A GitHub event failed here (${cut(e)}). It runs again if Kage restarts within 10 minutes; otherwise redeliver it from the app's Advanced page on GitHub.`,
  meetingOverCap: (perHour: number, title: string) => `More than ${perHour} meeting transcripts came in this hour, so I am skipping them. Send "${title}" again after the hour is up.`,
  meetingNoThread: (title: string) => `Notes for the meeting "${title}" could not open a thread here. Send it again.`,
  meetingFailed: (e: unknown) => `A meeting transcript failed here (${cut(e)}). Send it again.`,
  smsOverCap: (perHour: number) => `More than ${perHour} texts came in this hour, so I am storing them without answering until the hour is up. Each one counts in its campaign report.`,
  smsAuthFailed: (code: string) => `The SMS provider refused Kage's credentials (code ${code}), so I paused the campaigns that were sending. Fix the keys in secrets.json, then resume each campaign.`,
  smsReportUnposted: (tries: number, report: string) => `A campaign report did not post in its thread after ${tries} tries, so I marked the campaign done and put the report here:\n${report}`,
  smsReplyFailed: (place: string, code: string) => `A text reply to ${place} did not go out: the SMS provider said ${code}.`,
  afkP0: (who: string, where: string, note: string, callFailed: string | undefined) => `:rotating_light: P0 from ${who} in ${where}: ${note}\n${callFailed ? `Could not phone you (${callFailed}).` : 'Calling you now.'}`,
  afkHeld: (who: string, where: string, why: string, reply: string) => `Held a reply to ${who} in ${where} (${why}). Post it yourself if it is fine:\n${reply}`,
  afkReplied: (urgency: string, who: string, where: string, note: string, reply: string) => `${urgency === 'p0' || urgency === 'high' ? ':exclamation: ' : ''}Replied to ${who} in ${where}: ${note}\n> ${reply.replace(/\n/g, '\n> ')}`,
  agentLoopStopped: (agent: string, place: string, loop: string) => `I stopped answering agent \`${agent}\` in ${place}: ${loop}. Its posts are dropped while it is over the limit. A thread over the limit opens again when a person writes in it.`,
  slackDown: () => 'Slack has not reconnected for 6 minutes, so I may miss tags. I keep retrying. If it lasts, run `kage logs` on the Mac.',
  eventJobsPaused: (n: number) => `${n} event job${n === 1 ? ' is' : 's are'} paused because tripwires are off. Run \`kage config set tripwires.on true\` to turn ${n === 1 ? 'it' : 'them'} back on.`,
  jobHookOff: (job: string) => `A webhook call for job ${job} could not run: job webhooks are off (tripwires.hookPort is 0, or tripwires.on is false). The call was dropped.`,
  cronImportBad: () => 'Could not read the cron jobs exported from the panes (crons-import.json.bad). Watchers may need setting up again.',
  settingsUnplaced: (unplaced: string) => `Kage moved its settings into config.json. It could not place these old lines, so they sit under "unknown": ${unplaced}. Tell me what each one is for, and I will help place it.`,
  settingsRejected: (reason: string) => `Kage did not apply your last settings change and keeps the last good ones: ${reason}`,
  updateNpmFailed: (code: string) => `Kage pulled new code, but \`npm ci\` failed, so it stays on the code it runs. Run \`npm ci\` in ${code}, then \`kage restart\`.`,
  releaseHeld: (sha: string, why: string) => `Kage did not release ${sha.slice(0, 7)}, which ran 24 hours on this hub: ${why}. It checks again every hour.`,
  releaseStopped: (skip: string) => `Kage's release stopped part way: ${skip}.`,
  released: (version: string | undefined, url: string | undefined) => `Released Kage v${version}. <${url}|Release notes>`,
  limitLost: (lost: string[]) => `After the usage limit, ${lost.length} held message${lost.length === 1 ? '' : 's'} could not be resumed: ${lost.join(', ')}. Ask again in ${lost.length === 1 ? 'its thread' : 'their threads'}.`,
}

const RECENT = 100
const said = new Map<string, string>()

function remember(id: string, text: string): string {
  said.delete(text)
  said.set(text, id)
  if (said.size > RECENT) said.delete(said.keys().next().value!)
  return text
}

export const ownerLines = Object.fromEntries(Object.entries(lines).map(([id, line]) =>
  [id, (...a: never[]) => remember(id, (line as (...a: never[]) => string)(...a))])) as typeof lines

export const noticeOf = (text: string) => said.get(text) ?? 'other'
