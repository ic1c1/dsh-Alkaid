import { describe, it, expect } from 'vitest'
import {
  COMMANDER_TOOL_NAMES,
  WORKER_TOOL_NAMES,
  WORKER_EXEC_TOOLS,
  isExecutionTool,
  isControlTool,
  assertCommanderClean,
  assertWorkerCapable
} from '../../src/orchestrator/catalog'
import { computeCommanderRestriction } from '../../src/orchestrator/reconcile'

describe('P2 commander/worker structural isolation', () => {
  it('no commander tool is an execution tool', () => {
    for (const name of COMMANDER_TOOL_NAMES) {
      expect(isExecutionTool(name), `${name} must not be executable`).toBe(false)
    }
  })

  it('commander and worker tool sets are disjoint', () => {
    const overlap = COMMANDER_TOOL_NAMES.filter((n) => WORKER_TOOL_NAMES.includes(n))
    expect(overlap).toEqual([])
  })

  it('worker owns the execution tools and none of the control tools', () => {
    for (const t of WORKER_EXEC_TOOLS) expect(WORKER_TOOL_NAMES).toContain(t)
    for (const n of WORKER_TOOL_NAMES) expect(isControlTool(n)).toBe(false)
  })

  it('treats computer-use as an execution surface, not as a read tool', () => {
    // The desktop host mounts computer-use outside every preset, so the commander inherited
    // `cua_run_code` even though the CTF preset mounts no shell. A live test run then solved all
    // twenty challenges itself inside that tool, dispatched zero workers, and left the board
    // reporting assignments: 0 — the loop the plugin exists for was never exercised.
    expect(isExecutionTool('cua_run_code')).toBe(true)
    expect(isExecutionTool('cua_get_capabilities')).toBe(true)
    expect(() => assertCommanderClean([...COMMANDER_TOOL_NAMES, 'cua_run_code'])).toThrow(/execution/i)
    // Ordinary reads stay legal.
    expect(isExecutionTool('alkaid_board')).toBe(false)
    expect(isExecutionTool('ctf_kb')).toBe(false)
  })

  it('assertCommanderClean accepts the commander set but rejects a leaked shell tool', () => {
    expect(() => assertCommanderClean(COMMANDER_TOOL_NAMES)).not.toThrow()
    expect(() => assertCommanderClean([...COMMANDER_TOOL_NAMES, 'bash'])).toThrow(/execution/i)
    expect(() => assertCommanderClean([...COMMANDER_TOOL_NAMES, 'mcp__kali__run'])).toThrow(
      /execution/i
    )
  })

  it('assertWorkerCapable requires exec tools and rejects control tools', () => {
    expect(() => assertWorkerCapable(WORKER_TOOL_NAMES)).not.toThrow()
    expect(() => assertWorkerCapable(WORKER_TOOL_NAMES.filter((n) => n !== 'alkaid_run'))).toThrow(
      /exec/i
    )
    expect(() => assertWorkerCapable([...WORKER_TOOL_NAMES, 'alkaid_spawn'])).toThrow(/control/i)
  })

  it('dynamic restriction strips execution tools (incl. newly mounted mcp__) from commander', () => {
    const visible = ['alkaid_board', 'alkaid_spawn', 'read', 'write', 'bash', 'mcp__kali__run', 'alkaid_run']
    const filter = computeCommanderRestriction(visible)
    expect(filter.deny).toEqual(expect.arrayContaining(['read', 'write', 'bash', 'mcp__kali__run', 'alkaid_run']))
    expect(filter.deny).not.toContain('alkaid_board')
    expect(filter.deny).not.toContain('alkaid_spawn')
  })
})
