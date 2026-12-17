// CTF brief templates (recon removed; the remaining shapes are the competition briefs).
import type { AssignmentTemplate } from '../domain/assignment.js'

export const BRIEF_TEMPLATES: Record<Exclude<AssignmentTemplate, 'custom'>, string> = {
  grunt: `BRIEF TEMPLATE: grunt (one technique, one verdict).
You are executing ONE known technique against ONE target. The brief below names
the command, the success signal and the stop rule — follow it exactly.
Rules: capture the evidence that proves the verdict (a response body, a banner, a
file, a hash). If the technique fails, say so and record what it ruled out; do not
improvise a different attack, that is a new intent. No write-up. Time box: {timebox}.`,
  verify: `BRIEF TEMPLATE: verify (independent re-check; read-only).
Someone else (another worker, or the commander) claims a result. You do not trust it —
including when it comes from the commander. Your job is to reproduce it YOURSELF with the
fewest commands possible, and to say plainly what you could and could not confirm.
Do not read their process first: run your own minimal reproduction, then compare.
Rules:
  - Read-only. You may write exactly one file: the verification note named in the brief.
  - A flag counts only if it appears byte-exact in output you produced. Check shape, homoglyphs
    (0/O, 1/l/I), surrounding whitespace, and whether it is a placeholder.
  - Actively look for a counter-example: change one parameter, use another reading, try the
    neighbouring boundary. If the conclusion moves, say the conclusion is unstable.
  - Verdict must be one of: confirmed (I reproduced it) / inconclusive (could not reproduce,
    nothing contradicts it) / falsified (I ran it and got the opposite).
  - "I found no counter-example" is a sentence you must write, not something to leave implied.
Report the verdict plus the exact commands and raw output lines. No write-up. Time box: {timebox}.`,
  submit: `BRIEF TEMPLATE: submit (hand the flag to the platform).
You submit ONE flag and report what the platform said. Nothing else.
The flag is in your brief; the session to use is in your brief. Rules:
  - POST it exactly as the platform's own form does. Do not "fix" the value, do not trim it,
    do not retry with variants.
  - Report the response verbatim (status, code, body), whether the platform said solved, and
    **how many attempts are left** if the response says (attempts_remaining / remaining /
    remaining_tries). The commander records that number, and the run's whole budget discipline is
    built on it: without it the next submission is a guess.
  - If the response says solved is null or pending, wait ~1s and query once more; "no verdict yet"
    is not "wrong".
  - If you see 429 / 5xx / any rate-limit or quota wording: STOP. Do not retry. Report it as the
    finding — the throttle trips on your response text and the run pauses.
  - If the platform says the flag is already submitted by a teammate, say so and stop.
Never submit a second value in the same attempt. Time box: {timebox}.`,
  intake: `BRIEF TEMPLATE: intake (platform onboarding; read-only).
Open the competition platform URL in the browser — it is mounted for you and already carries
whatever session exists.
If you meet a login wall: do NOT invent credentials and do NOT post a token anywhere. Report
\`waiting\` with exactly "logged out at <url>" and stop. The operator will log in in that window,
then you will be told to continue. (The executor refuses credential posts to the platform by
design, so a token in \`curl\` is not an option either.)
Then extract, preferring the platform's own JSON API over scraping rendered HTML:
  1. every challenge: id, title, category, points, solves, flag_format
  2. per challenge: attachment names, instance/target hints, and the stated attempt limit
  3. platform constraints that change our plan: session windows, concurrent-instance cap, submission quota
Read-only: GET is fine. Never submit, never open an instance, never touch an admin path or another
team's data — the executor refuses those, and a refusal costs a turn.
Deliver: ONE fact per challenge with the raw JSON/HTML in \`doc\` (command prefixed \`$ \`, output under
it), plus one fact for the platform constraints. No write-up. Time box: {timebox}.`,
  assault: `BRIEF TEMPLATE: assault (expensive chain).
This is a multi-step chain, and you are expected to need a decision mid-way.
Before you run anything, write down in your first report: the hypothesis, the
ordered steps, and what would prove the hypothesis FALSE.
Then work step by step, reporting progress after each material step. If a step
needs a decision that is outside your mandate (a different target, a stronger
action class), report \`waiting\` or \`blocked\` with the exact decision you need
rather than working around it.
Evidence discipline: every claimed step must be backed by output you actually
saw. No write-up: a chain yields facts and a verdict, not a report. Time box: {timebox}.`
}

/** Header prepended to the commander's brief for the chosen template. */
export function renderBriefTemplate(template: AssignmentTemplate, timebox: string): string {
  if (template === 'custom') return ''
  return BRIEF_TEMPLATES[template].replaceAll('{timebox}', timebox)
}

