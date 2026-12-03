import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * The page-tracking switch, on the server side.
 *
 * Until 3 Dec 2026 `page_tracking` was a promise to the browser: the site read
 * it and chose whether to report, and a site that ignored it recorded views
 * anyway. These are the decisions that make it a fact about the database.
 */

let result = { data: { feature_toggles: {} }, error: null }
let reads = 0

vi.mock('./db.js', () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            reads += 1
            return result
          },
        }),
      }),
    }),
  },
}))

const {
  TRACKED_EVENTS,
  pageTrackingDisabled,
  pageTrackingEnabled,
  _resetTrackingCache,
} = await import('./features.js')

beforeEach(() => {
  result = { data: { feature_toggles: {} }, error: null }
  reads = 0
  _resetTrackingCache()
})

describe('which events the switch owns', () => {
  it('covers the analytics vocabulary', () => {
    expect(TRACKED_EVENTS).toContain('page_view')
    expect(TRACKED_EVENTS).toContain('product_viewed')
    expect(TRACKED_EVENTS).toContain('add_to_cart')
  })

  it('never covers health or error telemetry', () => {
    // A shop turning off analytics has not asked to be told its site is down.
    expect(TRACKED_EVENTS).not.toContain('health_ok')
    expect(TRACKED_EVENTS).not.toContain('health_fail')
    expect(TRACKED_EVENTS).not.toContain('error')
  })
})

describe('reading the switch', () => {
  it('only an explicit false disables tracking', () => {
    expect(pageTrackingDisabled({ page_tracking: { enabled: false } })).toBe(true)
    expect(pageTrackingDisabled({ page_tracking: { enabled: true } })).toBe(false)
  })

  it('treats a missing switch as ON, not off', () => {
    // Every shop that has never opened this tab has no key at all. Reading that
    // as "off" would have zeroed every existing site's analytics on deploy.
    expect(pageTrackingDisabled({})).toBe(false)
    expect(pageTrackingDisabled(undefined)).toBe(false)
    expect(pageTrackingDisabled({ page_tracking: {} })).toBe(false)
  })

  it('reads the row once and then remembers it', async () => {
    result = { data: { feature_toggles: { page_tracking: { enabled: false } } }, error: null }

    expect(await pageTrackingEnabled('shop-1')).toBe(false)
    expect(await pageTrackingEnabled('shop-1')).toBe(false)
    expect(reads).toBe(1)
  })

  it('caches per shop, not globally', async () => {
    result = { data: { feature_toggles: { page_tracking: { enabled: false } } }, error: null }
    expect(await pageTrackingEnabled('shop-1')).toBe(false)

    result = { data: { feature_toggles: { page_tracking: { enabled: true } } }, error: null }
    expect(await pageTrackingEnabled('shop-2')).toBe(true)
    expect(reads).toBe(2)
  })

  it('keeps tracking ON when the settings read fails', async () => {
    // The switch is the owner's preference about their own data, not a visitor
    // consent gate. A database blip must not silently zero every shop's traffic.
    result = { data: null, error: { message: 'connection reset' } }
    expect(await pageTrackingEnabled('shop-1')).toBe(true)
  })
})
