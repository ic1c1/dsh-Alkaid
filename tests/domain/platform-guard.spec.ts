import { describe, it, expect } from 'vitest'
import { classifyCommand, pathsInCommand } from '../../src/exec/backend'
import { targetsInCommand } from '../../src/domain/scope'
import { isPlatformHost, normaliseHost, platformGuard } from '../../src/domain/platform-guard'

// A CTF authorises you to break the challenges, never the platform hosting them. These are the
// cases that decide whether the rule is real or decorative.

const hosts = ['ctf.example.com']
const check = (command: string) => {
  const classification = classifyCommand(command)
  // Exactly what the executor uses, so a bare host in `hydra host …` is extracted too.
  const targets = targetsInCommand(command)
  return platformGuard({
    platformHosts: hosts,
    targets,
    action: classification.action === 'unknown' ? 'run' : classification.action,
    paths: pathsInCommand(command),
    commandText: command
  })
}

describe('platform hosts', () => {
  it('normalises urls and matches subdomains', () => {
    expect(normaliseHost('https://CTF.Example.com:8443/api/v1/challenges')).toBe('ctf.example.com')
    expect(isPlatformHost('api.ctf.example.com', hosts)).toBe(true)
    expect(isPlatformHost('ctf.example.com.evil.net', hosts)).toBe(false)
    expect(isPlatformHost('10.0.0.5', hosts)).toBe(false)
  })
})

describe('what stays allowed', () => {
  it('reads the challenge list and a statement', () => {
    expect(check('curl -s https://ctf.example.com/api/v1/challenges').refused).toBe(false)
    expect(check('curl -s "https://ctf.example.com/challenges/12"').refused).toBe(false)
  })

  it('submits a flag', () => {
    expect(check('curl -X POST https://ctf.example.com/api/v1/submit -d "flag=x"').refused).toBe(false)
  })

  it('manages our own instance', () => {
    expect(check('curl -X POST https://ctf.example.com/api/v1/instances -d "{}"').refused).toBe(false)
    expect(check('curl -X DELETE https://ctf.example.com/api/v1/instances/12').refused).toBe(false)
  })

  it('leaves the challenge targets alone', () => {
    const verdict = platformGuard({
      platformHosts: hosts,
      targets: ['10.0.0.5'],
      action: 'exploit',
      paths: ['/login']
    })
    expect(verdict.refused).toBe(false)
  })
})

describe('what is refused', () => {
  it('any attack class against the platform, whatever the mandate says', () => {
    for (const command of [
      'nuclei -u https://ctf.example.com',
      'sqlmap -u "https://ctf.example.com/api/v1/challenges?id=1"',
      'hydra -l admin -P rock.txt ctf.example.com http-post-form "/login:u=^USER^"'
    ]) {
      expect(check(command).refused, command).toBe(true)
    }
  })

  it('reads of platform administration and other teams’ data', () => {
    for (const command of [
      'curl -s https://ctf.example.com/admin/users',
      'curl -s https://ctf.example.com/api/v1/users',
      'curl -s "https://ctf.example.com/challenges/../../.git/config"'
    ]) {
      expect(check(command).refused, command).toBe(true)
    }
  })

  it('writes that are not submission or instance management', () => {
    for (const command of [
      'curl -X POST https://ctf.example.com/api/v1/scoreboard/reset -d "{}"',
      'curl -X PUT https://ctf.example.com/api/v1/teams/7 -d "{}"'
    ]) {
      expect(check(command).refused, command).toBe(true)
    }
  })

  it('names the host and says why, so the refusal teaches instead of just blocking', () => {
    const verdict = check('nuclei -u https://ctf.example.com')
    expect(verdict.host).toBe('ctf.example.com')
    expect(verdict.reason).toMatch(/out of bounds|rule violation/)
  })
})
