import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Hono } from 'hono'

/**
 * `GET /api/whoami` exists so two humans never have to guess what a key is: the
 * dashboard's "Test this key" button, and a developer wiring a build.
 *
 * The assertions that matter are about which shop and site are answered, and what
 * happens when a read fails — a failure must not render as "no site".
 */

const SHOP = 'a24f64a5-cd51-4bce-b31b-76fc73355c16'
const SITE = '22222222-3333-4444-5555-666666666666'

let shopResult = { data: { id: SHOP, name: 'Freshfold', slug: 'freshfold' }, error: null }
let siteResult = { data: { id: SITE, name: 'freshfold.co.ke', url: 'https://freshfold.co.ke/', verified_at: null }, error: null }
let siteReads = 0

vi.mock('../db.js', () => ({
  supabase: {
    from: (table) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (table === 'sites') {
              siteReads += 1
              return siteResult
            }
            return shopResult
          },
        }),
      }),
    }),
  },
}))

const { whoamiRoutes } = await import('./whoami.js')

function mount({ shopId = SHOP, siteId = SITE, scopes = ['read', 'analytics', 'inquiry'], canWrite = false } = {}) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('shopId', shopId)
    c.set('siteId', siteId)
    c.set('scopes', scopes)
    c.set('canWrite', canWrite)
    await next()
  })
  app.route('/api/whoami', whoamiRoutes)
  return app.request('/api/whoami')
}

beforeEach(() => {
  shopResult = { data: { id: SHOP, name: 'Freshfold', slug: 'freshfold' }, error: null }
  siteResult = { data: { id: SITE, name: 'freshfold.co.ke', url: 'https://freshfold.co.ke/', verified_at: null }, error: null }
  siteReads = 0
})

describe('what a key is', () => {
  it('names the shop and the storefront the key was issued for', async () => {
    const res = await mount()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.shop).toEqual({ id: SHOP, name: 'Freshfold', slug: 'freshfold' })
    expect(body.site.id).toBe(SITE)
    expect(body.scopes).toEqual(['read', 'analytics', 'inquiry'])
    expect(body.can_write).toBe(false)
  })

  it('answers a shop-level key without inventing a site', async () => {
    const res = await mount({ siteId: null })
    const body = await res.json()
    expect(body.site).toBeNull()
    // No site id means no site query at all.
    expect(siteReads).toBe(0)
  })

  it('passes the scope list through rather than recomputing it', async () => {
    const res = await mount({ scopes: ['read'] })
    const body = await res.json()
    expect(body.scopes).toEqual(['read'])
  })
})

describe('when the database will not answer', () => {
  it('404s a key whose shop no longer exists', async () => {
    shopResult = { data: null, error: null }
    const res = await mount()
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error).toMatch(/no longer exists/i)
  })

  it('500s a failed shop read instead of claiming the shop is gone', async () => {
    shopResult = { data: null, error: { message: 'connection reset' } }
    const res = await mount()
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/could not read/i)
  })

  it('500s a failed site read instead of rendering a shop-level key', async () => {
    // The dangerous direction: a per-storefront key silently losing its site
    // would look identical to a legacy key, and attribution would silently stop.
    siteResult = { data: null, error: { message: 'connection reset' } }
    const res = await mount()
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/site/i)
  })
})
