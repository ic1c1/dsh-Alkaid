import { describe, it, expect } from 'vitest'
import { looksLikeReportRequest, reportRefusalMessage } from '../../src/runtime/report-guard'

// The guard exists because prose did not hold: a live engagement whose system prompt
// said "REPORTS ARE ON REQUEST ... do not spend a worker on write-ups" dispatched two
// workers to write markdown reports anyway (611K tokens). These cases pin both sides —
// what must be refused, and what ordinary work must still be allowed through.

describe('report-writing guard', () => {
  const refused = [
    '整理成报告，按 kb016 版式，写到 report/SHZQ_FULL_ASSESSMENT.md',
    '写一份主报告：/Student/ 逐页鉴权不一致',
    '请你出报告，低危项清单 + 负证据附录',
    '把这次评估成文，输出到 .md',
    'write a report summarising the authz findings',
    'draft the assessment document for the client',
    'save this as report/SHZQ_AUTHZ.md'
  ]

  const allowed = [
    'probe /Student/ for per-page authz differences; report each observation as its own fact',
    '把扫描结果报告给我，一条一行事实',
    '报告扫描结果，不要写文件',
    'cheap recon: alive / exposed / how hard — no exploitation',
    'extract the JS bundle and list candidate API paths',
    'enumerate studentid= values on studentmienmodal.aspx and record status + length'
  ]

  for (const brief of refused) {
    it(`refuses: ${brief.slice(0, 46)}`, () => {
      expect(looksLikeReportRequest(brief).refused).toBe(true)
    })
  }

  for (const brief of allowed) {
    it(`allows: ${brief.slice(0, 46)}`, () => {
      expect(looksLikeReportRequest(brief).refused).toBe(false)
    })
  }

  it('says what to do instead of only saying no', () => {
    const message = reportRefusalMessage('写一份主报告')
    expect(message).toMatch(/on request/i)
    expect(message).toMatch(/facts/)
    expect(message).toMatch(/summary/)
  })

  it('treats an empty brief as not a report request', () => {
    expect(looksLikeReportRequest('').refused).toBe(false)
    expect(looksLikeReportRequest('   ').refused).toBe(false)
  })
})
