import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Hono } from 'hono'

/**
 * The legacy page-view route obeys the same switch as /api/events.
 *
 * A site on the older route must stop recording too, or the toggle would only
 * work for sites that had already been migrated — and the owner has no way to
 * know which route a given storefront uses.
 */

const SHOP = 'a24f64a5-cd51-4bce-b31b-76fc73355c16'
const SITE = '22222222-3333-4444-5555-666666666666'

let toggles = {}
let inserted = []

vi.mock('../db.js', () => ({
  supabase: {
    from: (table) => {
      if (table === 'store_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { feature_toggles: toggles }, error: null }),
            }),
          }),
        }
      }
      if (table === 'page_views') {
        return {
          insert: async (row) => {
            inserted.push(row)
            return { error: null }
          },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  },
}))

const { pageViewsRoutes } = await import('./pageViews.js')
const { _resetTrackingCache } = await import('../features.js')

function mount() {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('shopId', SHOP)
    c.set('siteId', SITE)
    await next()
  })
  app.route('/api/page-views', pageViewsRoutes)
  return app.request('/api/page-views', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', referer: 'https://google.com/' },
    body: JSON.stringify({ page: '/shop' }),
  })
}

beforeEach(() => {
  toggles = {}
  inserted = []
  _resetTrackingCache()
})

describe('legacy page views', () => {
  it('records when the switch is absent', async () => {
    const res = await mount()
    expect(res.status).toBe(201)
    expect(inserted).toHaveLength(1)
    expect(inserted[0].page).toBe('/shop')
  })

  it('refuses to record when the owner switched tracking off', async () => {
    toggles = { page_tracking: { enabled: false } }
    const res = await mount()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.skipped).toMatch(/page tracking is off/i)
    expect(inserted).toHaveLength(0)
  })
})
