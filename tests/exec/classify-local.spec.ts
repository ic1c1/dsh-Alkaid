import { describe, it, expect } from 'vitest'
import { classifyCommand } from '../../src/exec/backend'

// A read-only mandate used to refuse the worker's own local tooling: `python`, `jq`,
// `awk`, `grep >` and `rm` all came back "outside mandate scope", so an engagement could
// fetch responses and then do nothing with them. Local work touches no target: it is
// classified `local` with no side effect and needs no grant.

describe('command classification: local vs target', () => {
  const local = [
    'python3 parse.py responses/body.html',
    'jq -r .data evidence/cfg.json',
    'grep -c "ailab" chunk-162bc2c2.js > counts.txt',
    'awk -F, "{print $2}" ledger.csv | sort -u',
    'cat body.html | sed -n "1,40p"',
    'rm -f /tmp/scratch.png',
    'node -e "console.log(1)"',
    'base64 -d blob.b64 > blob.bin'
  ]

  const targetTouching = {
    'curl -s https://59.76.186.231/ailab/v1/user/userInfo/': 'fetch',
    // POST with a body to a path naming neither a read nor a mutation: unproven, so it is
    // `probe` — allowed by a read-only grant, recorded as unproven.
    'curl -X POST https://t.example/x -d @payload.json': 'probe',
    'curl -X POST https://t.example/delete -d "search=1"': 'write',
    'curl -X POST https://t.example/user/remove -d "id=1"': 'write',
    'curl -s "https://t.example/admin/learning/condition/download/user/code/path" -X POST -d @p.json': 'fetch',
    'curl -X POST https://t.example/api/login -d user=a': 'credential',
    'nmap -sV 59.76.186.231': 'scan',
    'sqlmap -u https://t.example/x?id=1': 'exploit',
    'hydra -l admin -P pass.txt 10.0.0.1 ssh': 'credential',
    'git push origin main': 'submit',
    'curl --version': 'fetch'
  }

  for (const command of local) {
    it(`treats as local: ${command.slice(0, 46)}`, () => {
      const verdict = classifyCommand(command)
      expect(verdict.action, command).toBe('local')
      expect(verdict.side_effect).toBe('none')
      expect(verdict.requires_confirm).toBe(false)
    })
  }

  for (const [command, action] of Object.entries(targetTouching)) {
    it(`treats as ${action}: ${command.slice(0, 46)}`, () => {
      const verdict = classifyCommand(command)
      expect(verdict.action, command).toBe(action)
    })
  }

  it('never calls a scanner or exploit tool local, even with a bare argument list', () => {
    expect(classifyCommand('nuclei -l hosts.txt').action).toBe('exploit')
    expect(classifyCommand('nmap').action).toBe('scan')
  })

  it('keeps an empty command unclassifiable', () => {
    expect(classifyCommand('   ').action).toBe('unknown')
    expect(classifyCommand('   ').requires_confirm).toBe(true)
  })
})
