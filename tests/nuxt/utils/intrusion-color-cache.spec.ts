import { afterEach, describe, expect, it, vi } from 'vitest'
import { createObjectCache, createTokenCache, themeSignature } from '~/utils/intrusion/color-cache'

describe('intrusion token cache', () => {
  it('resolves a token once and reuses it until invalidated', () => {
    const resolve = vi.fn((name: string) => `rgb(${name.length}, 0, 0)`)
    const cache = createTokenCache()
    expect(cache.get('--color-info', resolve)).toBe(`rgb(${'--color-info'.length}, 0, 0)`)
    expect(cache.get('--color-info', resolve)).toBe(`rgb(${'--color-info'.length}, 0, 0)`)
    // A second token is resolved and cached independently.
    expect(cache.get('--color-sale', resolve)).toBe(`rgb(${'--color-sale'.length}, 0, 0)`)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(cache.size).toBe(2)
  })

  it('re-resolves the token after invalidate (theme switch)', () => {
    const values = new Map([
      ['--color-info', '#1151ff'],
      ['--color-sale', '#d30005'],
    ])
    const cache = createTokenCache()
    const resolve = (name: string) => values.get(name) ?? ''
    expect(cache.get('--color-info', resolve)).toBe('#1151ff')
    // Simulate the dark theme re-declaring the token.
    values.set('--color-info', '#66a3ff')
    expect(cache.get('--color-info', resolve)).toBe('#1151ff') // still cached
    cache.invalidate()
    expect(cache.get('--color-info', resolve)).toBe('#66a3ff')
  })
})

describe('intrusion object cache (sprites)', () => {
  it('builds once per key and reuses the same object', () => {
    const make = vi.fn(() => ({ id: 'sprite' }))
    const cache = createObjectCache<{ id: string }>()
    const first = cache.get('key-a', make)
    const second = cache.get('key-a', make)
    expect(first).toBe(second)
    expect(make).toHaveBeenCalledTimes(1)
  })

  it('rebuilds every key after invalidate (DPR change)', () => {
    let generation = 0
    const make = () => ({ generation: ++generation })
    const cache = createObjectCache<{ generation: number }>()
    const old = cache.get('0|#fff|sprite', make)
    cache.invalidate()
    const fresh = cache.get('0|#fff|sprite', make)
    expect(fresh).not.toBe(old)
    expect(cache.size).toBe(1)
  })
})

describe('themeSignature', () => {
  const root = () => document.documentElement

  afterEach(() => {
    root().removeAttribute('class')
    root().removeAttribute('style')
  })

  it('changes when the root class or inline style changes', () => {
    const base = themeSignature(root())
    root().setAttribute('class', 'dark')
    const dark = themeSignature(root())
    expect(dark).not.toBe(base)
    root().removeAttribute('class')
    root().style.setProperty('--color-ink', '#eee')
    expect(themeSignature(root())).not.toBe(dark)
  })

  it('is stable for an unchanged theme', () => {
    root().setAttribute('class', 'dark')
    expect(themeSignature(root())).toBe(themeSignature(root()))
  })
})
