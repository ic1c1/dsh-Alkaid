// Structural guard: a worker brief may not ask for a written report.
//
// Doctrine already says reports are on request (sections.ts + preset prose). A live
// engagement with that text in its system prompt still dispatched workers to write
// reports — 162KB across three revisions — and the first version of THIS guard let all
// three through while refusing an innocent brief. Both failure modes are recorded here
// because they are what the matcher is shaped against:
//
//   false negative: "写一份可直接提交教育 SRC 的中文报告 report\AILAB_..._231.md"
//     — the verb sat 15 characters from 报告 (window was 8), and the path used a
//       Windows backslash (only "/" was recognised).
//   false positive: "写副作用立刻停并报告"
//     — 报告 used as a verb ("and report back"); refusing it cost a dispatch slot.
//
// So: match an ARTEFACT (a report path, a document extension, or wording that only
// appears when commissioning a document), keep the verb window generous, and exclude
// the verb sense of 报告. What is NOT banned: writing evidence files, long-form fact
// docs, or noting "report back".

/** Ways a brief names a report artefact. */
const ARTEFACT_PATTERNS: RegExp[] = [
  // report\x.md, report/x.md, reports/…  (Windows backslash matters: the live
  // engagement used `report\AILAB_59_76_186_231.md` and slipped through.)
  /reports?[\\/][^\s"'`）)]*\.(md|markdown|docx?|pdf)/i,
  /reports?[\\/]/i,
  // Any markdown/doc path named as an output.
  /(写|撰写|产出|生成|整理|归档|输出|保存|落到|放到|拼成|编制|起草)[^。；;\n]{0,40}\.(md|markdown|docx?|pdf)\b/i,
  // Commissioning wording that only appears when the product is a document.
  /可直接提交/,
  /(中文|正式|终版|定稿)(漏洞)?报告/,
  /评估报告|测试报告|渗透报告|安全评估/,
  // Appendices and methodology write-ups are documents too: a live brief asked to
  // "写成方法论 / 负证据附录" without ever using the word 报告.
  /写成[^。；;\n]{0,8}(方法论|附录|文档|评估|报告)/,
  /(负证据|方法学|方法论|技术)(附录|专章|专节)/,
  /report\s+(file|document|markdown)/i,
  /\bwrite-?up\b/i,
  /\b(draft|compose|produce|prepare|write)\s+(a\s+|the\s+)?(report|assessment\s+document)\b/i
]

/** Verb → report noun, generous window, with the verb sense of 报告 excluded. */
const VERB_NOUN = /(写|撰写|产出|生成|整理|归档|输出|编制|起草|拟)[^。；;\n]{0,40}报告/g

/** 报告 as a verb: "并报告", "立刻报告", "报告给我", "报告回来". */
const REPORT_AS_VERB = /(并|再|立刻|立即|马上|随时|直接|及时|然后|之后)报告|报告(给|我|一下|回来|上来|完毕)/

export interface ReportRequestVerdict {
  refused: boolean
  /** The phrase that matched, for the error message. */
  matched?: string
}

/**
 * Does this brief commission a written report?
 *
 * A false positive costs one clarification; a false negative costs an engagement's
 * budget (measured: 611K tokens, then 162KB of reports nobody asked for). The window is
 * therefore generous, and the only thing excluded is 报告 used as a verb.
 */
export function looksLikeReportRequest(brief: string): ReportRequestVerdict {
  const text = String(brief ?? '')
  if (text.trim() === '') return { refused: false }

  for (const pattern of ARTEFACT_PATTERNS) {
    const match = pattern.exec(text)
    if (match !== null) return { refused: true, matched: match[0].trim() }
  }

  for (const match of text.matchAll(VERB_NOUN)) {
    const phrase = match[0]
    // "写副作用立刻停并报告" is the verb sense: the noun is the action, not an object.
    if (REPORT_AS_VERB.test(phrase)) continue
    return { refused: true, matched: phrase.trim() }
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
 * The gate is a host approval, the same channel that mints a mandate: a human answers
 * it, so the model cannot manufacture consent by writing "the operator asked" into a
 * brief.
 */
export const REPORT_APPROVAL_ACTION = 'report'
