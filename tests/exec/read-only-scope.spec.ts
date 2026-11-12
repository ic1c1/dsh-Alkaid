import { describe, it, expect } from 'vitest'
import { classifyCommand } from '../../src/exec/backend'
import { actionCovers } from '../../src/domain/scope'

// The operator's question: does read-only still mean "GET only"? These cases pin the
// answer end to end — classify, then check it against a `['scan','read']` mandate.
describe('what a read-only mandate can actually do', () => {
  const mandate = ['scan', 'read']
  const verdict = (command: string): { action: string; allowed: boolean } => {
    const c = classifyCommand(command)
    return { action: c.action, allowed: actionCovers(mandate, c.action) }
  }

  it('allows reads, read-shaped POSTs and unproven probe POSTs', () => {
    expect(verdict('curl -s https://h/x').allowed).toBe(true)
    expect(verdict('curl -X POST https://h/api/list -d "{}"').allowed).toBe(true)
    expect(verdict('curl -X POST https://h/api/echo -d "{}"').action).toBe('probe')
    expect(verdict('curl -X POST https://h/api/echo -d "{}"').allowed).toBe(true)
    expect(verdict('curl -X POST https://h/graphql -d "query={a}"').allowed).toBe(true)
  })

  it('still refuses anything that names a state change', () => {
    expect(verdict('curl -X POST https://h/item/delete -d "id=1"').allowed).toBe(false)
    expect(verdict('curl -X POST https://h/user/remove -d "id=1"').allowed).toBe(false)
    expect(verdict('curl -X PUT https://h/item/1 -d "{}"').allowed).toBe(false)
    expect(verdict('curl -X DELETE https://h/item/1').allowed).toBe(false)
    expect(verdict('curl -X POST https://h/admin/upload -F file=@x').allowed).toBe(false)
  })

  it('is not fooled by a body that mentions read-shaped words', () => {
    // The earlier version matched the whole command line, so "search=1" in a body made a
    // delete look like a read.
    expect(verdict('curl -X POST https://h/item/delete -d "search=1"').action).toBe('write')
  })

  it('treats an auth flow as a credential action, not a read', () => {
    expect(verdict('curl -X POST https://h/api/login -d "u=a"').action).toBe('credential')
  })
})
