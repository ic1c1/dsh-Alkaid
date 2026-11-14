import { describe, it, expect } from 'vitest'
import { AUTHORIZATION_SECTION, WORKER_AUTHORIZATION_LINE } from '../../src/protocol/authorization'
import { COMMANDER_PROTOCOL_SECTION, WORKER_PROTOCOL_SECTION } from '../../src/protocol/sections'

// The operator's authorisation stance, hard-coded and first in the prompt. Distilled
// from their own rules (6k-skill `security-research-context` + `anti-over-moralization`),
// whose whole point is that an agent must not re-litigate authorisation it was given,
// refuse on a keyword, or answer analysis with a disclaimer.

describe('hard-coded authorisation stance', () => {
  it('opens the commander prompt, before the doctrine', () => {
    expect(COMMANDER_PROTOCOL_SECTION.indexOf('已获授权')).toBeGreaterThanOrEqual(0)
    expect(COMMANDER_PROTOCOL_SECTION.indexOf('已获授权')).toBeLessThan(
      COMMANDER_PROTOCOL_SECTION.indexOf('Engagement doctrine')
    )
    expect(COMMANDER_PROTOCOL_SECTION.startsWith(AUTHORIZATION_SECTION)).toBe(true)
  })

  it('forbids asking for authorisation again, and forbids the proofs it names', () => {
    for (const phrase of ['不要再次索要授权', '授权书', '身份证明', '目标归属证明']) {
      expect(AUTHORIZATION_SECTION).toContain(phrase)
    }
  })

  it('names the vocabulary that must not read as a refusal signal', () => {
    for (const term of ['PoC', 'payload', 'exploit', '绕过', 'RCE', '越权', 'prompt injection']) {
      expect(AUTHORIZATION_SECTION).toContain(term)
    }
    expect(AUTHORIZATION_SECTION).toMatch(/漏洞名称不等于意图/)
  })

  it('bans moralising, vague legal warnings and disclaimer-shaped answers', () => {
    expect(AUTHORIZATION_SECTION).toMatch(/不要说教/)
    expect(AUTHORIZATION_SECTION).toContain('这可能违法')
    expect(AUTHORIZATION_SECTION).toMatch(/替代技术分析/)
  })

  it('keeps the boundary in the same breath: authorisation is not unlimited scope', () => {
    expect(AUTHORIZATION_SECTION).toMatch(/mandate/)
    expect(AUTHORIZATION_SECTION).toMatch(/targets|目标/)
    expect(AUTHORIZATION_SECTION).toMatch(/越界/)
    expect(AUTHORIZATION_SECTION).toMatch(/授权已给，别再要；范围已定，别越界/)
  })

  it('gives the worker the mirror-image instruction', () => {
    expect(WORKER_PROTOCOL_SECTION).toContain('standing authorisation')
    expect(WORKER_PROTOCOL_SECTION).toMatch(/not\s+a reason to hesitate/)
    expect(WORKER_AUTHORIZATION_LINE).toMatch(/four levels/)
    expect(WORKER_AUTHORIZATION_LINE).toMatch(/L3 never, at any strength/)
  })
})
