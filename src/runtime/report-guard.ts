// Structural guard: a worker brief may not ask for a written report.
//
// Doctrine already says reports are on request (sections.ts rule 17, plus the preset
// prose). A live engagement with that text in its system prompt still dispatched two
// workers to write markdown reports — 611K tokens spent on artifacts the operator had
// not asked for. Prose lost, so the chokepoint gets a real check: every document-shaped
// task has to pass through `alkaid_spawn` to become work, and that is where we can say no.
//
// What this is NOT: a ban on writing files. Workers legitimately save raw output as
// evidence, and facts carry long-form `doc`. It only refuses a BRIEF whose point is to
// produce a report document.

/** Chinese and English phrasings that mean "produce a report/document". */
const PATTERNS: RegExp[] = [
  // 写报告 / 出一份报告 / 生成报告 / 撰写报告 / 成文
  /(写|出|生成|产出|撰写|整理|起草|拟定)\s*(一|两|三|几)?\s*(份|个|篇)?\s*[^。；;,\n]{0,8}报告/,
  /报告\s*(正文|定稿|成文)/,
  /\b(成文|落报告)\b/,
  // 报告 / 文档 + 落盘动作
  /(写|生成|产出|保存|落盘|放到|输出)[^。；;\n]{0,12}(\.md\b|report\/|报告目录|报告夹)/,
  /(report|reports)\/[A-Za-z0-9_.\-]+\.(md|markdown|docx?|pdf)/i,
  // English
  /\bwrite\s+(up|a\s+report|the\s+report|reports?)\b/i,
  /\b(draft|compose|produce|prepare)\s+(a\s+|the\s+)?(report|write-?up|assessment\s+document)\b/i,
  /\bwrite-?up\b/i,
  /\breport\s+(file|document|markdown)\b/i
]

export interface ReportRequestVerdict {
  refused: boolean
  /** The phrase that matched, for the error message. */
  matched?: string
}

/**
 * Does this brief ask for a written report?
 *
 * Deliberately narrow: it looks for a document-production verb near "报告/report", or a
 * report path/`.md` target, so ordinary work ("报告扫描结果", "report findings as facts")
 * still passes. A false positive costs one clarification; a false negative costs a
 * whole engagement's budget, so the trade is intentional.
 */
export function looksLikeReportRequest(brief: string): ReportRequestVerdict {
  const text = String(brief ?? '')
  if (text.trim() === '') return { refused: false }
  for (const pattern of PATTERNS) {
    const match = pattern.exec(text)
    if (match !== null) return { refused: true, matched: match[0].trim() }
  }
  return { refused: false }
}

/** The message the commander gets instead of a worker it cannot use. */
export function reportRefusalMessage(matched: string | undefined): string {
  const phrase = matched === undefined ? 'this brief' : `"${matched}"`
  return (
    `refused: brief looks like a report-writing task (${phrase}). ` +
    'Reports are on request: the operator decides which findings are worth writing up, and writes them from your facts in their own session. ' +
    'Record what was observed as facts (with a doc for long-form output) and give the operator a short summary with the ids — then stop.'
  )
}

/**
 * Report work is not forbidden — it is the OPERATOR'S to authorise.
 *
 * The first version of this guard refused every report brief outright, which over-
 * corrected: "on request" has to mean requestable. The gate is therefore a host
 * approval, the same channel that mints a mandate — a human answers it, so the model
 * cannot manufacture consent by writing "the operator asked for this" into a brief.
 */
export const REPORT_APPROVAL_ACTION = 'report'
