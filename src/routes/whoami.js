import { Hono } from 'hono'
import { supabase } from '../db.js'
import { shopIdOf, siteIdOf } from '../auth.js'

export const whoamiRoutes = new Hono()

/**
 * What this key is.
 *
 * The point is not diagnostics for us — it is that a dashboard button can answer
 * "is this the right key?" in one click, and a developer can prove which shop a
 * key belongs to before wiring it into a build. Without it, the only way to check
 * a key is to guess at a data route and interpret its failure.
 *
 * ⚠️ It answers with the shop's NAME and SLUG and nothing else about the tenant.
 * `/api/shop` already publishes those, so this is not a new disclosure. It
 * deliberately does not return the shop's settings, contact details or any id
 * beyond the one the token was issued for.
 */
whoamiRoutes.get('/', async (c) => {
  const shopId = shopIdOf(c)
  const siteId = siteIdOf(c)

  const { data: shop, error } = await supabase
    .from('shops')
    .select('id, name, slug')
    .eq('id', shopId)
    .maybeSingle()

  if (error) {
    console.error('[whoami] shop read failed:', error.message)
    return c.json({ error: 'Could not read this shop' }, 500)
  }
  // A token that resolves to a shop which no longer exists is a broken credential,
  // not an empty answer. Saying so is more useful than returning `shop: null`.
  if (!shop) return c.json({ error: 'This key points at a shop that no longer exists' }, 404)

  let site = null
  if (siteId) {
    const { data: row, error: siteError } = await supabase
      .from('sites')
      .select('id, name, url, verified_at')
      .eq('id', siteId)
      .maybeSingle()

    // A site read failure must not turn into "shop-level key": that would make a
    // per-storefront key look un-scoped, which is the opposite of the truth.
    if (siteError) {
      console.error('[whoami] site read failed:', siteError.message)
      return c.json({ error: 'Could not read this site' }, 500)
    }
    site = row
      ? {
          id: row.id,
          name: row.name,
          url: row.url,
          verified_at: row.verified_at ?? null,
        }
      : null
  }

  return c.json({
    ok: true,
    shop: { id: shop.id, name: shop.name, slug: shop.slug },
    site,
    scopes: c.get('scopes') ?? [],
    can_write: c.get('canWrite') === true,
  })
})
