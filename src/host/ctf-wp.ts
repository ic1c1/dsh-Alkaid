/**
 * Per-challenge writeups, assembled from the graph — with the process, not just the result.
 *
 * A writeup that says "found the flag in the vault" is a claim. A writeup that says which shell,
 * which command, which output — in order, from the challenge's own starting point — is a
 * reproduction. The difference is entirely whether each step's command and output were captured
 * while they happened, so this generator does two things: it renders the steps it can prove, and
 * it names every step it cannot. The gaps are the point: they are the difference between "we
 * solved it" and "you can solve it too".
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Challenge } from '../domain/challenge.js'
import type { Submission } from '../domain/challenge.js'
import type { Fact, Intent } from '../graph/types.js'
import type { Assignment } from '../domain/assignment.js'
import type { Report } from '../domain/report.js'
import { oneLine } from '../projection/untrusted.js'

export interface WriteupInput {
  challenge: Challenge
  facts: readonly Fact[]
  submissions: readonly Submission[]
  assignments: readonly Assignment[]
  reports: readonly Report[]
  intents: readonly Intent[]
}

const KIND_LABEL: Record<string, string> = {
  progress: '进度',
  waiting: '等待',
  blocked: '受阻',
  ready: '完成',
  failed: '失败',
  cancelled: '取消'
}

export interface ReproStep {
  /** 1-based, continuous across the whole writeup: this is the order a reader follows. */
  n: number
  factId: string
  title: string
  summary: string
  coverage: string | null
  commands: { command: string; output: string }[]
  /** A script or dump that was recorded but not as `$ command` lines. */
  block: string | null
}

/**
 * Pull ordered command→output pairs out of a fact's doc.
 *
 * The convention is the cheap one that survives contact with a terminal: a line starting with `$ `
 * begins a command, everything until the next `$ ` line is its output. Fenced blocks that are not
 * `$`-prefixed are kept as a single block, because a solve script pasted into a doc is also
 * reproducible — it just cannot be split into steps.
 */
export function extractCommands(doc: string | null): { commands: { command: string; output: string }[]; block: string | null } {
  if (doc === null || doc.trim() === '') return { commands: [], block: null }
  const lines = doc.split('\n')
  const commands: { command: string; output: string[] }[] = []
  const leftovers: string[] = []
  let current: { command: string; output: string[] } | null = null
  for (const line of lines) {
    const match = /^\s*\$\s+(.*)$/.exec(line)
    if (match !== null) {
      if (current !== null) commands.push(current)
      current = { command: match[1] ?? '', output: [] }
    } else if (current !== null) {
      current.output.push(line)
    } else {
      leftovers.push(line)
    }
  }
  if (current !== null) commands.push(current)
  const block = leftovers.join('\n').trim()
  return {
    commands: commands.map((c) => ({ command: c.command, output: c.output.join('\n').trim() })),
    block: block === '' ? null : block
  }
}

function stamp(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '?'
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString().replace('T', ' ').slice(0, 16) : value
}

/** One markdown writeup: deterministic skeleton, no model call, no token cost. */
export function renderWriteup(input: WriteupInput): { markdown: string; gaps: string[] } {
  const { challenge, facts, submissions, assignments, reports, intents } = input
  const gaps: string[] = []

  const challengeFacts = facts
    .filter((f) => f.challenge_id === challenge.id)
    .slice()
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
  const supersededBy = new Map<string, string>()
  for (const fact of facts) for (const old of fact.supersedes ?? []) supersededBy.set(old, fact.id)

  const accepted = submissions.find((s) => s.verdict === 'accepted')
  const sent = submissions.filter((s) => s.sent !== false)
  const solvedAt = accepted?.at ?? challenge.updated_at

  // Steps, in the order they were observed. A step without a command is still a step, and saying
  // so is more useful than dropping it: the reader learns what was not recorded.
  const steps: ReproStep[] = []
  let n = 0
  for (const fact of challengeFacts) {
    const { commands, block } = extractCommands(fact.doc)
    const keep = commands.length > 0 || block !== null
    if (!keep) {
      gaps.push(`${fact.id}「${oneLine(fact.title, 40)}」没有记录命令与输出，这一步无法复现`)
      continue
    }
    n += 1
    steps.push({
      n,
      factId: fact.id,
      title: fact.title,
      summary: fact.summary,
      coverage: fact.coverage,
      commands,
      block
    })
  }
  if (challengeFacts.length > 0 && steps.length === 0) {
    gaps.push('整道题没有任何一条「命令 + 输出」：wp 只剩台账，读者无法照着复现')
  }
  if (challengeFacts.length === 0) {
    gaps.push('没有锚到这道题的事实：wp 里只有台账，没有过程')
  }
  if (challenge.flag === null) gaps.push('题目标记为已解但没有 flag 记录')
  if (accepted === undefined) gaps.push('台账里没有 accepted 的提交：所谓“解出”没有证据链')

  const deadEnds = challengeFacts.filter((f) => supersededBy.has(f.id))
  const negatives = challengeFacts.filter(
    (f) =>
      f.coverage !== null &&
      /(不存在|未部署|没有|未发现|未找到|not found|absent|no such)/i.test(`${f.title} ${f.summary}`)
  )

  const tools = [...new Set(steps.flatMap((s) => s.commands.map((c) => (c.command.trim().split(/\s+/)[0] ?? '').replace(/^\.\//, ''))))].filter(
    (t) => t !== ''
  )

  const stepBlocks = steps.map((step) => {
    const lines: string[] = [`### 步骤 ${step.n} — ${step.title}`, '', step.summary]
    if (step.coverage !== null && step.coverage !== '') lines.push(`> 覆盖：${step.coverage}`)
    for (const [i, cmd] of step.commands.entries()) {
      lines.push('', `**命令 ${step.n}.${i + 1}**`, '', '```bash', `$ ${cmd.command}`, ...(cmd.output === '' ? [] : [cmd.output]), '```')
    }
    if (step.block !== null) {
      lines.push('', '**记录片段**', '', '```', step.block.slice(0, 6000), '```')
    }
    return lines.join('\n')
  })

  const submissionRows = submissions
    .slice()
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(
      (s) =>
        `| ${stamp(s.at)} | ${s.attempt} | \`${s.flag}\` | ${s.verdict}${s.sent === false ? '（演练）' : ''} | ${
          s.attempts_remaining === null ? '—' : s.attempts_remaining
        } |`
    )

  const timeline = [
    ...assignments.map((a) => ({
      at: a.created_at,
      text: `派单 ${a.id}（${a.template}）→ ${a.status}${a.terminal_reason === null ? '' : ` · ${a.terminal_reason}`}`
    })),
    ...reports.map((r) => ({ at: r.created_at, text: `工兵报告 ${r.id}（${KIND_LABEL[r.kind] ?? r.kind}）${oneLine(r.text, 80)}` })),
    ...submissions.map((s) => ({
      at: s.at,
      text: `提交第 ${s.attempt} 次 → ${s.verdict}${s.sent === false ? '（演练，未发送）' : ''}`
    }))
  ]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((row) => `- \`${stamp(row.at)}\` ${row.text}`)

  const prerequisites = [
    challenge.target === null ? '' : `- **入口**：\`${challenge.target}\``,
    challenge.attachments.length === 0 ? '' : `- **附件**：${challenge.attachments.join('、')}`,
    challenge.attempt_limit === null && challenge.attempts_remaining === null
      ? '- **提交额度**：题面未记录'
      : `- **提交额度**：${challenge.attempt_limit ?? '?'} 次，已用 ${sent.length} 次`,
    tools.length === 0 ? '' : `- **用到的工具**：${tools.join('、')}`,
    challenge.category === 'web' || challenge.category === 'pwn'
      ? '- **需要**：能访问目标内网的环境（实例/VPN），以及一次可用的平台会话'
      : ''
  ].filter((line) => line !== '')

  const markdown = [
    '---',
    `title: "${challenge.title.replace(/"/g, '\\"')}"`,
    `category: ${challenge.category}`,
    `points: ${challenge.points}`,
    `solves: ${challenge.solves ?? '—'}`,
    `flag_format: "${challenge.flag_format ?? ''}"`,
    `status: ${challenge.status}`,
    `target: "${challenge.target ?? ''}"`,
    `solved_at: "${stamp(solvedAt)}"`,
    `attempts_sent: ${sent.length}`,
    `steps: ${steps.length}`,
    '---',
    '',
    `# ${challenge.title}`,
    '',
    '## 一句话',
    '',
    challenge.flag === null
      ? '（未记录 flag）'
      : `拿到的 flag：\`${challenge.flag}\`（第 ${accepted?.attempt ?? '?'} 次提交被接受）`,
    '',
    '## 复现前置',
    '',
    ...(prerequisites.length === 0 ? ['（未记录环境要求）'] : prerequisites),
    '',
    '## 复现步骤',
    '',
    ...(stepBlocks.length === 0 ? ['（没有可复现的步骤——见文末“尚未写清的部分”）'] : stepBlocks),
    '',
    '## 死路与修正',
    '',
    ...(deadEnds.length === 0 && negatives.length === 0
      ? ['（这道题没有记录死路——通常是没记，而不是没走过）']
      : [
          ...negatives.map(
            (f) => `- **死路** ${f.title}：${oneLine(f.summary, 160)}${f.coverage === null ? '' : `（覆盖：${f.coverage}）`}`
          ),
          ...deadEnds.map((f) => `- **被推翻** ${f.title}：${oneLine(f.summary, 160)} → 由 ${supersededBy.get(f.id)} 更正`)
        ]),
    '',
    '## 提交台账',
    '',
    '| 时间 | 第几次 | 提交值 | 结果 | 平台剩余 |',
    '|---|---|---|---|---|',
    ...(submissionRows.length === 0 ? ['| — | — | — | — | — |'] : submissionRows),
    '',
    '## 时间线',
    '',
    ...(timeline.length === 0 ? ['（无记录）'] : timeline),
    '',
    '## 意图',
    '',
    ...(intents.length === 0
      ? ['（无）']
      : intents.map((i) => `- ${i.id}（${i.to === null ? '未结' : `结于 ${i.to}`}）：${oneLine(i.description, 120)}`)),
    '',
    '## 复现检查',
    '',
    '- [ ] 前置里的入口/附件在今天仍然拿得到',
    '- [ ] 从上往下依次执行步骤，能得到同样的输出',
    '- [ ] flag 与本文记录的字符串逐字一致',
    '',
    '## 尚未写清的部分',
    '',
    ...(gaps.length === 0 ? ['（材料齐全）'] : gaps.map((g) => `- ${g}`))
  ].join('\n')

  return { markdown, gaps }
}

/** Where writeups live: `<engagement>/wp/chNNN.md`, next to the graph, not inside it. */
export function writeupPath(engagementDir: string, challengeId: string): string {
  return join(engagementDir, 'wp', `${challengeId}.md`)
}

export async function writeWriteup(engagementDir: string, challengeId: string, markdown: string): Promise<string> {
  const dir = join(engagementDir, 'wp')
  await mkdir(dir, { recursive: true })
  const path = writeupPath(engagementDir, challengeId)
  await writeFile(path, markdown, 'utf8')
  return path
}
