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

/**
 * A report artefact: the report directory, or wording that only appears when commissioning
 * a document.
 */
const REPORT_PATH = /(^|[\\/])(reports?|deliverables?|writeups?)[\\/]/i

const REPORT_WORDING: RegExp[] = [
  // Commissioning language: you only say this when the product is a document.
  /可直接提交/,
  /(中文|正式|终版|定稿)(漏洞)?报告/,
  /评估报告|测试报告|渗透报告|安全评估/,
  /写成[^。；;\n]{0,8}(方法论|附录|文档|评估|报告)/,
  /(负证据|方法学|方法论|技术)(附录|专章|专节)/,
  /report\s+(file|document|markdown)/i,
  /\bwrite-?up\b/i,
  /\b(draft|compose|produce|prepare|write)\s+(a\s+|the\s+)?(report|assessment\s+document)\b/i
]

/**
 * Working notes. A live engagement had four dispatches refused for "写 recon/RCZP_RECON.md"
 * and similar — but a recon ledger is exactly the working product this project asks for
 * (facts and their evidence live in the graph, and notes beside them are how a long
 * engagement stays auditable). Only documents aimed at a reader are refused.
 */
const NOTE_PATH =
  /(^|[\\/])(recon|work|notes?|evidence|raw|data|tmp|temp|scratch|ledger|ledgers|assets?|logs?|drafts?|statements?|challenges?|prompts?|briefs?|tasks?)[\\/]/i

/**
 * Turning a statement into readable files is not writing a report.
 *
 * A live CTF engagement had two dispatch attempts refused because the brief said "split the
 * challenge JSON into per-challenge statement files" and one of them was `…/SAMPLE-005.md`.
 * The object of the verb was a statement, not a document for a reader.
 */
const STATEMENT_WORK =
  /(拆|拆分|拆成|切分|生成|落盘|导出|整理|抽出|解析)[^。；;\n]{0,30}(题面|题目|题干|statement|challenge|brief)/i

/** Any document-shaped target a brief names. */
const DOC_TARGET = /([\w.\-\\/]*\.(md|markdown|docx?|pdf))\b/gi

/** Verb → report noun, generous window, with the verb sense of 报告 excluded. */
const VERB_NOUN = /(写|撰写|产出|生成|整理|归档|输出|编制|起草|拟)[^。；;\n]{0,40}报告/g

/** 报告 as a verb: "并报告", "立刻报告", "报告给我". */
const REPORT_AS_VERB = /(并|再|立刻|立即|马上|随时|直接|及时|然后|之后)报告|报告(给|我|一下|回来|上来|完毕)/

export interface ReportRequestVerdict {
  refused: boolean
  /** The phrase that matched, for the error message. */
  matched?: string
}

/**
 * Does this brief commission a written report?
 *
 * A false positive costs a dispatch slot and the commander's trust — it refused a recon
 * ledger four times in one engagement. A false negative costs the engagement's budget. The
 * order below therefore tries to be precise rather than merely strict: an explicit report
 * directory or report wording always refuses, a document under a working-note directory is
 * allowed, and only then does the looser verb→noun test run.
 */
export function looksLikeReportRequest(brief: string): ReportRequestVerdict {
  const text = String(brief ?? '')
  if (text.trim() === '') return { refused: false }

  const reportPath = REPORT_PATH.exec(text)
  if (reportPath !== null) return { refused: true, matched: reportPath[0].trim() }

  for (const pattern of REPORT_WORDING) {
    const match = pattern.exec(text)
    if (match !== null) return { refused: true, matched: match[0].trim() }
  }

  const docs = [...text.matchAll(DOC_TARGET)].map((m) => m[1] ?? '')
  const aimedAtReader = docs.filter((path) => !NOTE_PATH.test(path))
  if (aimedAtReader.length > 0) {
    return { refused: true, matched: aimedAtReader[0] }
  }
  if (docs.length > 0) {
    // Every document this brief names is a working note; nothing here is a report.
    return { refused: false }
  }

  if (STATEMENT_WORK.test(text)) return { refused: false }

  for (const match of text.matchAll(VERB_NOUN)) {
    const phrase = match[0]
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
