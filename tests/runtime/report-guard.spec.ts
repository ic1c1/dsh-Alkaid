import { describe, it, expect } from 'vitest'
import { looksLikeReportRequest, reportRefusalMessage } from '../../src/runtime/report-guard'

// Regression corpus: the refusals are the REAL briefs that slipped through a live
// engagement on 2026-11-09 (they cost 162KB of reports across three revisions), plus
// the innocuous brief the first matcher wrongly refused. Both directions are pinned.

describe('report-writing guard', () => {
  const mustRefuse = [
    // verb 15 characters away from the noun, and a Windows backslash path
    '纯本地写作，零请求… 任务：写一份可直接提交教育 SRC 的中文报告 `report\\AILAB_59_76_186_231.md`',
    '任务：产出新文件 `report\\AILAB_59_76_186_231_v2.md`（不要改动 v1）',
    '任务：产出 `report\\AILAB_59_76_186_231_v3.md`（不得修改 v1、v2）',
    '把 9 个已关闭面逐条写成四要素负证据，并把五态判据写成方法论',
    '写一份主报告：/Student/ 逐页鉴权不一致 + 对象参数被求值',
    // real refusals from the 2026-11-12 engagement that SHOULD have been refused
    '把结论写成 report\\HEBAU_RCZP_XFIRE.md，可直接提交',
    '任务：写文档/报告，供 SRC 评审',
    '出一份评估报告给甲方',
    '整理成报告，按 kb016 版式',
    'output the assessment to report/SHZQ_AUTHZ.md',
    'write a report summarising the authz findings',
    'draft the assessment document for the client'
  ]

  const mustAllow = [
    // the false positive from the live run: 报告 as a verb
    '若命中会写入的端点，立刻停并报告',
    '遇到 429 就停手，并报告给我',
    'probe /Student/ for per-page authz differences; report each observation as its own fact',
    '把扫描结果报告给我，一条一行事实',
    '报告扫描结果，不要写文件',
    'cheap recon: alive / exposed / how hard — no exploitation',
    'enumerate studentid= values and record status + length as facts',
    'audit whether /learning/condition/download/user/code/path was in our own ledger',
    'write the raw response body to evidence/ and cite the id',
    // real briefs from the 2026-11-12 engagement that were WRONGLY refused: working notes
    '把侦察过程写成 recon/RCZP_RECON.md，逐条带证据 id',
    '写 work/HEBAU_NOTES.md：记录所有已测端点与结论',
    '更新 notes/ledger.md 里的端点状态'
  ]

  for (const brief of mustRefuse) {
    it(`refuses: ${brief.slice(0, 52)}`, () => {
      expect(looksLikeReportRequest(brief).refused, brief).toBe(true)
    })
  }

  for (const brief of mustAllow) {
    it(`allows: ${brief.slice(0, 52)}`, () => {
      expect(looksLikeReportRequest(brief).refused, brief).toBe(false)
    })
  }

  it('names the artefact it matched', () => {
    const verdict = looksLikeReportRequest('任务：产出报告 `report\\AILAB_v2.md`')
    expect(verdict.refused).toBe(true)
    expect(verdict.matched).toMatch(/report/i)
  })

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

// The 2026-11-13 practice-competition refusals, verbatim.
describe('statement files are work, not deliverables', () => {
  const allowed = [
    '把题目 JSON 拆成 statements/SAMPLE-005.md，逐题一份给解题兵读',
    '解析 challenge 列表，生成 challenges/ch012.md 题面文件',
    '写 prompts/web.md 里的打法摘要给工兵'
  ]
  const stillRefused = [
    '写一份可直接提交的中文报告 report/HEBAU.md',
    '把结论写成 report/SAMPLE-005.md 交给评审'
  ]
  for (const brief of allowed) {
    it(`allows: ${brief.slice(0, 30)}`, () => {
      expect(looksLikeReportRequest(brief).refused).toBe(false)
    })
  }
  for (const brief of stillRefused) {
    it(`refuses: ${brief.slice(0, 30)}`, () => {
      expect(looksLikeReportRequest(brief).refused).toBe(true)
    })
  }
})
