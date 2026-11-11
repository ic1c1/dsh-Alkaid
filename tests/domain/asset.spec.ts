import { describe, it, expect } from 'vitest'
import { assetKey, inferAssetType, normaliseLabel } from '../../src/domain/asset'

// Identity is computed, not submitted (ARTEX's rule). These cases are the ones that
// destroyed the denominator in a live engagement: two probes of one endpoint, the same
// host written four ways, and a query string that must not fork an endpoint into N assets.

describe('asset identity', () => {
  it('treats two parameter values of one endpoint as one asset', () => {
    expect(assetKey('endpoint', 'https://h.example/x?id=7')).toBe(assetKey('endpoint', 'https://h.example/x?id=9'))
    expect(assetKey('endpoint', 'https://h.example/x?id=7')).toBe('endpoint:h.example/x')
  })

  it('normalises scheme, case, default ports and fragments', () => {
    const forms = [
      'https://H.example/a',
      'http://h.example/a',
      'https://h.example:443/a',
      'https://h.example/a#top',
      'HTTPS://h.example/a'
    ]
    const keys = new Set(forms.map((f) => assetKey('endpoint', f)))
    expect([...keys]).toEqual(['endpoint:h.example/a'])
  })

  it('keeps non-default ports and paths distinct', () => {
    expect(normaliseLabel('service', 'h.example:8443')).toBe('h.example:8443')
    expect(assetKey('endpoint', 'h.example/a')).not.toBe(assetKey('endpoint', 'h.example/b'))
  })

  it('infers a type when the caller does not name one', () => {
    expect(inferAssetType('10.0.0.5')).toBe('ip')
    expect(inferAssetType('h.example:8443')).toBe('service')
    expect(inferAssetType('https://h.example/api/v1/x')).toBe('endpoint')
    expect(inferAssetType('h.example')).toBe('host')
  })

  it('never lets a bare host collide with an endpoint', () => {
    expect(assetKey('host', 'h.example')).not.toBe(assetKey('endpoint', 'h.example'))
  })
})
