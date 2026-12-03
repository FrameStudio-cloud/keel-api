import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Hono } from 'hono'

/**
 * The page-tracking switch, enforced at the write.
 *
 * The behaviour that matters: a site that ignores the owner's switch records
 * nothing, and a broken site still reports its health. Both are asserted here
 * because they point in opposite directions, and only one of them is obvious.
 */

const SHOP = 'a24f64a5-cd51-4bce-b31b-76fc73355c16'
const SITE = '22222222-3333-4444-5555-666666666666'

let toggles = {}
let togglesError = null
let inserted = []

vi.mock('../db.js', () => ({
  supabase: {
    from: (table) => {
      if (table === 'store_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: togglesError ? null : { feature_toggles: toggles },
                error: togglesError,
              }),
            }),
          }),
        }
      }
      if (table === 'sites') {
        return {
          select: () => ({
            eq: () => ({
              eq: async () => ({ data: [{ id: SITE }], error: null }),
            }),
          }),
        }
      }
      if (table === 'site_events') {
        return {
          insert: async (rows) => {
            inserted.push(rows)
            return { error: null }
          },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
    rpc: async () => ({ data: true }),
  },
}))

const { eventsRoutes } = await import('./events.js')
const { _resetTrackingCache } = await import('../features.js')

function mount(body, { shopId = SHOP, siteId = SITE } = {}) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('shopId', shopId)
    c.set('siteId', siteId)
    await next()
  })
  app.route('/api/events', eventsRoutes)
  return app.request('/api/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  toggles = {}
  togglesError = null
  inserted = []
  _resetTrackingCache()
})

describe('with tracking switched off', () => {
  beforeEach(() => {
    toggles = { page_tracking: { enabled: false } }
  })

  it('drops a page view and says why, without calling it an error', async () => {
    const res = await mount({ name: 'page_view', path: '/' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.accepted).toBe(0)
    expect(body.skipped).toMatch(/page tracking is off/i)
    expect(inserted).toHaveLength(0)
  })

  it('drops every analytics event in a mixed batch', async () => {
    const res = await mount([
      { name: 'page_view', path: '/' },
      { name: 'product_viewed', properties: { name: 'Kikoi' } },
    ])
    const body = await res.json()
    expect(body.accepted).toBe(0)
    expect(inserted).toHaveLength(0)
  })

  it('still records health, because a broken site must still be visible', async () => {
    const res = await mount({ name: 'health_fail', properties: { resource: 'catalogue' } })
    expect(res.status).toBe(201)
    expect(inserted).toHaveLength(1)
    expect(inserted[0][0].name).toBe('health_fail')
  })

  it('still records errors', async () => {
    const res = await mount({ name: 'error', properties: { message: 'boom' } })
    expect(res.status).toBe(201)
    expect(inserted).toHaveLength(1)
  })
})

describe('with tracking on', () => {
  it('records page views', async () => {
    const res = await mount({ name: 'page_view', path: '/' })
    expect(res.status).toBe(201)
    expect(inserted).toHaveLength(1)
  })

  it('accepts when there is no switch at all', async () => {
    toggles = {}
    const res = await mount({ name: 'page_view', path: '/' })
    expect(res.status).toBe(201)
  })

  it('does not disable tracking when the settings read fails', async () => {
    togglesError = { message: 'connection reset' }
    const res = await mount({ name: 'page_view', path: '/' })
    expect(res.status).toBe(201)
  })
})
