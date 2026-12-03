import { supabase } from './db.js'

/**
 * The shop's own feature switches, as the API has to see them.
 *
 * `store_settings.feature_toggles` is `{ <key>: { enabled: boolean } }` — the
 * same object `/api/settings` publishes, and the same keys the site's manifest
 * declares. The dashboard's Website → Features tab writes it, so until now the
 * switch was a promise made to the browser and kept only by the browser: a site
 * that ignored it still recorded page views, and nothing on this side noticed.
 */

/**
 * Events the page-tracking switch owns.
 *
 * Health and error events are deliberately NOT here. They exist so a broken site
 * is visible, and a shop turning off analytics has not asked to be told its site
 * is down. `feature_used` is analytics — it is a product interaction, not a fault.
 */
export const TRACKED_EVENTS = ['page_view', 'product_viewed', 'add_to_cart', 'feature_used']

/**
 * Pure: is tracking explicitly switched off?
 *
 * ⚠️ ABSENT IS NOT OFF. A shop that has never opened this switch has no
 * `page_tracking` key at all, and treating that as "off" would zero the analytics
 * of every existing site the day this shipped. Only an explicit `false` disables.
 */
export function pageTrackingDisabled(toggles) {
  return toggles?.page_tracking?.enabled === false
}

/**
 * Cache, because `/api/page-views` is the highest-volume write on this API.
 *
 * One round trip per page view would double the reads to record a single number.
 * A minute of staleness is the cost: an owner who turns tracking off sees one
 * more minute of views at most, and the site is being redeployed to pick up the
 * manifest anyway.
 */
const CACHE_MS = 60_000
const cache = new Map()

/** Test seam — a module-level cache would otherwise leak between cases. */
export function _resetTrackingCache() {
  cache.clear()
}

/**
 * Read the switch for a shop.
 *
 * ⚠️ FAILURE DIRECTION: a read that fails does NOT disable tracking. The switch
 * is the owner's own preference about their own analytics, not a visitor consent
 * gate, and a database blip that silently zeroed every shop's traffic would be a
 * far bigger and less visible failure than a minute of views recorded after
 * somebody switched it off. The error is logged rather than swallowed.
 */
export async function pageTrackingEnabled(shopId) {
  const hit = cache.get(shopId)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value

  const { data, error } = await supabase
    .from('store_settings')
    .select('feature_toggles')
    .eq('shop_id', shopId)
    .maybeSingle()

  if (error) {
    console.error('[features] could not read feature_toggles:', error.message)
    cache.set(shopId, { at: Date.now(), value: true })
    return true
  }

  // No settings row is not a shop that turned tracking off.
  const value = !pageTrackingDisabled(data?.feature_toggles)
  cache.set(shopId, { at: Date.now(), value })
  return value
}
