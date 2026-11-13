/**
 * Per-challenge writeups, assembled from the graph instead of remembered.
 *
 * The reference package does this with a prompt: a `ctf-writeup` skill that tells the model to
 * write `writeup.md` from the session it just had. That works only while the session is still in
 * context. Everything needed for the writeup is already in `.alkaid/` — the challenge, the facts
 * each worker reported with their raw output, the dead ends, the submission ledger and the exact
 * timestamps — so the skeleton is generated and the model only adds judgement.
 *
 * Format follows the same shape the reference asks for: metadata, summary, few steps, one path,
 * the flag. What Alkaid adds is what a hand-written writeup usually lacks: the dead ends and the
 * corrections, taken from facts that were superseded and facts that state what they covered.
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
  const solvedAt = accepted?.at ?? challenge.updated_at
  const tries = submissions.filter((s) => s.sent !== false).length

  if (challengeFacts.length === 0) {
    gaps.push('没有锚到这道题的事实：wp 里只有台账，没有过程。下次派单时把关键命令与输出写进事实的 doc。')
  }
  if (challenge.flag === null) gaps.push('题目标记为已解但没有 flag 记录。')
  if (accepted === undefined) gaps.push('台账里没有 accepted 的提交：所谓“解出”没有证据链。')

  const deadEnds = challengeFacts.filter((f) => supersededBy.has(f.id))
  const negatives = challengeFacts.filter(
    (f) => f.coverage !== null && /(不存在|未部署|没有|未发现|未找到|not found|absent|no such)/i.test(`${f.title} ${f.summary}`)
  )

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

  const factBlocks = challengeFacts.map((f) => {
    const marks = [
      f.coverage === null ? '' : `覆盖：${f.coverage}`,
      supersededBy.has(f.id) ? `**已被 ${supersededBy.get(f.id)} 取代**` : ''
    ]
      .filter((x) => x !== '')
      .join(' · ')
    const doc = f.doc === null || f.doc.trim() === '' ? '' : `\n\n\`\`\`\n${f.doc.trim().slice(0, 4000)}\n\`\`\``
    return `#### ${f.id} · ${f.title}\n\n${f.summary}${marks === '' ? '' : `\n\n> ${marks}`}${doc}`
  })

  const intentLines = intents.map((i) => `- ${i.id}（${i.to === null ? '未结' : `结于 ${i.to}`}）：${oneLine(i.description, 120)}`)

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
    `attempts_sent: ${tries}`,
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
    '## 时间线',
    '',
    ...(timeline.length === 0 ? ['（无记录）'] : timeline),
    '',
    '## 路线（按时间的事实）',
    '',
    ...(factBlocks.length === 0 ? ['（无锚定事实）'] : factBlocks),
    '',
    '## 死路与修正',
    '',
    ...(deadEnds.length === 0 && negatives.length === 0
      ? ['（这道题没有记录死路——通常是没记，而不是没走过）']
      : [
          ...negatives.map((f) => `- **死路** ${f.title}：${oneLine(f.summary, 160)}${f.coverage === null ? '' : `（覆盖：${f.coverage}）`}`),
          ...deadEnds.map((f) => `- **被推翻** ${f.title}：${oneLine(f.summary, 160)} → 由 ${supersededBy.get(f.id)} 更正`)
        ]),
    '',
    '## 提交台账',
    '',
    '| 时间 | 第几次 | 提交值 | 结果 | 平台剩余 |',
    '|---|---|---|---|---|',
    ...(submissionRows.length === 0 ? ['| — | — | — | — | — |'] : submissionRows),
    '',
    '## 意图',
    '',
    ...(intentLines.length === 0 ? ['（无）'] : intentLines),
    '',
    '## 还没写清的部分',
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
