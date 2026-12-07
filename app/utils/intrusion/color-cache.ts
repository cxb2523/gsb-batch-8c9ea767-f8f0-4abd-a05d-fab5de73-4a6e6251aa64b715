/**
 * Caches for the intrusion canvas.
 *
 * Canvas drawing can't read CSS variables, so design-token names are resolved
 * to literal colors once and reused each frame. That cache is only valid for
 * the theme it was read from: a light/dark switch re-declares the tokens on
 * `documentElement`, so the component invalidates it when the theme identity
 * changes. Sprites (1-bit bitmaps tinted with those colors and pre-scaled to
 * the canvas pixel density) are invalidated together with the colors, and
 * again whenever `devicePixelRatio`-driven density changes.
 *
 * Both caches are deliberately DOM-free so they can be unit-tested without a
 * canvas; callers supply the resolver/builders.
 */

export interface TokenCache {
  /** Resolve `name` once and reuse it until {@link invalidate}. */
  get(name: string, resolve: (name: string) => string): string
  /** Drop every cached entry. */
  invalidate(): void
  readonly size: number
}

export interface ObjectCache<V> {
  /** Return the cached value for `key`, building it with `make` on a miss. */
  get(key: string, make: () => V): V
  invalidate(): void
  readonly size: number
}

export function createTokenCache(): TokenCache {
  const tokens = new Map<string, string>()
  return {
    get(name, resolve) {
      let value = tokens.get(name)
      if (value === undefined) {
        value = resolve(name)
        tokens.set(name, value)
      }
      return value
    },
    invalidate() {
      tokens.clear()
    },
    get size() {
      return tokens.size
    },
  }
}

export function createObjectCache<V>(): ObjectCache<V> {
  const values = new Map<string, V>()
  return {
    get(key, make) {
      const cached = values.get(key)
      if (cached !== undefined) return cached
      const value = make()
      values.set(key, value)
      return value
    },
    invalidate() {
      values.clear()
    },
    get size() {
      return values.size
    },
  }
}

/**
 * Identity of the current theme, read from `documentElement`. Theme switches
 * normally change a class or a `data-theme`-style attribute there; direct
 * inline token overrides on `style` also change the attribute, so either way
 * the signature moves and the caches are invalidated.
 */
export function themeSignature(root: HTMLElement): string {
  return `${root.getAttribute('class') ?? ''}\u0000${root.getAttribute('style') ?? ''}`
}
