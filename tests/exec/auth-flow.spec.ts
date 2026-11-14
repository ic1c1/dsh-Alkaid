import { describe, it, expect } from 'vitest'
import { classifyCommand, namesAuthFlow, pathWords } from '../../src/exec/backend'
import { actionCovers } from '../../src/domain/scope'

// A live engagement lost its two best leads because the classifier matched "login" as a
// SUBSTRING: `GET /firstlogin.jsp` (first-login password chain) and `/nonlogin/**`
// (resources served precisely without login) were both classed `credential` and refused
// under a read-only mandate. Reading an auth page is reconnaissance; only submitting to one
// is a credential action.

describe('auth flows: tokens, not substrings', () => {
  it('splits paths into words, including camelCase', () => {
    expect(pathWords('/changePassword.jsp')).toEqual(['change', 'password', 'jsp'])
    expect(pathWords('/api/nonlogin/Portal_Index')).toEqual(['api', 'nonlogin', 'portal', 'index'])
  })

  it('recognises real auth words and glued forms', () => {
    expect(namesAuthFlow('/api/login/do')).toBe(true)
    expect(namesAuthFlow('/Login.jsp')).toBe(true)
    expect(namesAuthFlow('/changePassword')).toBe(true)
    expect(namesAuthFlow('/firstlogin.jsp')).toBe(true)
    expect(namesAuthFlow('/auth/otp/verify')).toBe(true)
  })

  it('does not match a word inside another word', () => {
    expect(namesAuthFlow('/nonlogin/api/list')).toBe(false)
    expect(namesAuthFlow('/myloginfo/x')).toBe(false)
    expect(namesAuthFlow('/portal/index')).toBe(false)
  })
})

describe('reading an auth page vs submitting to one', () => {
  const mandate = ['scan', 'read'] // read-only engagement
  const verdict = (command: string): { action: string; allowed: boolean } => {
    const c = classifyCommand(command)
    return { action: c.action, allowed: actionCovers(mandate, c.action) }
  }

  it('lets a read-only mandate read the leads that matter', () => {
    for (const command of [
      'curl -s "https://h/firstlogin.jsp?id=1"',
      'curl -s "https://h/nonlogin/api/list"',
      'curl -s "https://h/nonlogin/portal/index"',
      'curl -s "https://h/changePassword.jsp"',
      'curl -X POST "https://h/nonlogin/api/query" -d "{}"',
      'curl -s "https://h/login.jsp"'
    ]) {
      expect(verdict(command), command).toMatchObject({ action: expect.stringMatching(/fetch|probe/), allowed: true })
    }
  })

  it('still requires an explicit grant to submit credentials or change a password', () => {
    expect(verdict('curl -X POST "https://h/api/login/do" -d "user=a&pass=b"')).toEqual({
      action: 'credential',
      allowed: false
    })
    expect(verdict('curl -X POST "https://h/firstlogin.jsp" -d "newpass=x"')).toEqual({
      action: 'credential',
      allowed: false
    })
  })
})

describe('a read stays a read, even when the path is named like a write', () => {
  // From a live engagement: `GET /emp/api/media/upload?type=image` was classified `write`, so the
  // worker could not even READ BACK the file whose upload it was trying to prove — the line of
  // enquiry ended as "untested" instead of answered.
  it('classifies a bare GET to an upload-named path as a probe', () => {
    expect(classifyCommand('curl -sS "https://h/emp/api/media/upload?type=image"').action).toBe('probe')
  })

  it('keeps GET on a destructive path as a write', () => {
    expect(classifyCommand('curl -sS "https://h/api/user/delete?id=1"').action).toBe('write')
    expect(classifyCommand('curl -sS "https://h/api/session/logout"').action).toBe('write')
  })

  it('keeps the real mutations as writes', () => {
    expect(classifyCommand('curl -sS -F "media=@x.jsp" "https://h/emp/api/media/upload"').action).toBe('write')
    expect(classifyCommand('curl -sS -X POST "https://h/emp/api/media/upload" -d a=1').action).toBe('write')
    expect(classifyCommand('curl -sS -X DELETE "https://h/api/user/1"').action).toBe('write')
  })
})
