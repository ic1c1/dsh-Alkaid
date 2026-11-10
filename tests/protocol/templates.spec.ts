import { describe, it, expect } from 'vitest'
import {
  BRIEF_TEMPLATES,
  COMMANDER_PROTOCOL_SECTION,
  WORKER_PROTOCOL_SECTION,
  renderBriefTemplate
} from '../../src/protocol/sections'
import { ASSIGNMENT_TEMPLATES } from '../../src/domain/assignment'

describe('P1-5 / P2-7 doctrine and brief templates', () => {
  it('treats a report as an on-request deliverable, not an engagement output', () => {
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/REPORTS ARE ON REQUEST/)
    // Scheduling and negative-fact discipline, adopted from the operator's field method:
    // they are the parts that survive the base's "no write side" constraint.
    // Renamed when widening became an approval-gated step rather than a wall.
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/WIDENING IS THE OPERATOR'S CALL/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/EXHAUST BEFORE YOU EXPAND/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/NEVER ASK WHETHER TO CONTINUE/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/NEGATIVE FACTS ARE FORM-LEVEL/)
    expect(WORKER_PROTOCOL_SECTION).toMatch(/never as "this host/)
    // The worker half must be equally explicit, or it will happily produce documents.
    expect(WORKER_PROTOCOL_SECTION).toMatch(/do not write reports/i)
    for (const template of ['recon', 'grunt', 'assault'] as const) {
      const brief = renderBriefTemplate(template, '20m')
      expect(brief, template).toMatch(/No write-up/)
    }
  })

  it('the commander doctrine carries tactical rules, not just the loop', () => {
    // Each of these is a rule whose absence costs an engagement real time.
    for (const needle of ['CHEAP WINS FIRST', 'RECON BEFORE ASSAULT', 'CREDENTIAL REUSE', 'FAILURE CRITERION', 'HARVEST WHEN STUCK', 'HANDOVER']) {
      expect(COMMANDER_PROTOCOL_SECTION).toContain(needle)
    }
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/time_left/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/alkaid_recall/)
  })

  it('the worker charter tells it where long-form observations go', () => {
    expect(WORKER_PROTOCOL_SECTION).toMatch(/`doc`/)
    expect(WORKER_PROTOCOL_SECTION).toMatch(/alkaid_recall/)
  })

  it('every non-custom template has text and renders its time box', () => {
    for (const kind of ASSIGNMENT_TEMPLATES) {
      if (kind === 'custom') continue
      const rendered = renderBriefTemplate(kind, '12 minutes from spawn')
      expect(rendered.length).toBeGreaterThan(80)
      expect(rendered).not.toContain('{timebox}')
      expect(BRIEF_TEMPLATES[kind]).toContain('{timebox}')
    }
  })

  it('custom renders nothing extra', () => {
    expect(renderBriefTemplate('custom', 'x')).toBe('')
  })

  it('recon forbids exploitation and demands a difficulty estimate', () => {
    const recon = renderBriefTemplate('recon', '5 minutes')
    expect(recon).toMatch(/Do not exploit/i)
    expect(recon).toMatch(/Difficulty estimate/i)
  })

  it('assault demands a hypothesis, a falsifier and intermediate reports', () => {
    const assault = renderBriefTemplate('assault', '30 minutes from spawn')
    expect(assault).toMatch(/hypothesis/i)
    expect(assault).toMatch(/FALSE/i)
    expect(assault).toMatch(/waiting/)
    expect(assault).toContain('30 minutes from spawn')
  })
})