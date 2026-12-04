import { z } from 'zod'
import { supabase } from '../../db.js'

/**
 * Post tools for the local MCP server.
 *
 * ⚠️ `publish_post` IS THE ONLY WRITE THAT REACHES INSTAGRAM. The stdio server
 * has no user session, so it calls the `publish_for_shop` action in
 * `instagram-publish` with the service key. That action runs the same
 * `publishPostForShop` as the Queue's button - one pipeline, one limiter, one
 * duplicate guard. Creating and scheduling only write `posts`.
 *
 * Every tool takes `shop_id` explicitly, like the rest of this server. The
 * service key is global, so a wrong shop_id is a cross-tenant write; nothing
 * here derives the tenant for you.
 */

const POST_COLUMNS =
  'id, platform, caption, status, scheduled_at, post_type, product_id, media_url, media_urls, media_type, ig_media_id, published_at, publish_error, publish_attempts, next_attempt_at, created_at'

export const POST_PLATFORMS = ['instagram', 'tiktok', 'whatsapp']
const POST_TYPES = ['product_showcase', 'sale', 'new_arrival', 'back_in_stock', 'behind_scenes', 'testimonial', 'custom']

const text = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

const fail = (message) => ({
  content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
  isError: true,
})

export function normalizeMediaUrls(input) {
  const seen = new Set()
  const urls = []
  for (const entry of Array.isArray(input) ? input : []) {
    const url = String(entry ?? '').trim()
    // Only fetchable URLs. A local path or a blob would fail at publish time.
    if (!/^https:\/\//i.test(url)) continue
    if (seen.has(url)) continue
    seen.add(url)
    urls.push(url)
    if (urls.length >= 10) break
  }
  return urls
}

/**
 * What is wrong with a post that is about to be scheduled, or null.
 *
 * A draft is allowed to be incomplete - that is what a draft is. A scheduled
 * Instagram post without a photo is the silent no-show this project has already
 * fixed twice, so it is refused here with the same reason.
 */
export function validateSchedule({ platform, caption, mediaUrls, mediaType = 'image' }) {
  if (!POST_PLATFORMS.includes(platform)) {
    return 'platform must be instagram, tiktok or whatsapp'
  }
  // A Story has no caption on Instagram, so it must not be required here.
  const isStory = String(mediaType || '').toLowerCase() === 'stories'
  if (!isStory && !String(caption ?? '').trim()) {
    return 'A scheduled post needs a caption'
  }
  if (platform === 'instagram' && !(mediaUrls || []).length) {
    return 'A scheduled Instagram post needs at least one photo (media_urls), or a product that has one'
  }
  return null
}

export function postStatusFor(scheduledAt) {
  return scheduledAt ? 'scheduled' : 'draft'
}

async function productImage(shop_id, product_id) {
  const { data, error } = await supabase
    .from('products')
    .select('image')
    .eq('id', product_id)
    .eq('shop_id', shop_id)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const image = String(data?.image || '')
  return /^https:\/\//i.test(image) ? image : null
}

export const listPosts = {
  name: 'list_posts',
  description:
    'List draft, scheduled or published posts for a shop. Read-only. Filter by status, platform and scheduled date.',
  params: {
    shop_id: z.string().uuid().describe('The shop ID'),
    status: z.enum(['draft', 'scheduled', 'published']).optional().describe('Filter by post status'),
    platform: z.enum(POST_PLATFORMS).optional().describe('Filter by platform'),
    from: z.string().optional().describe('ISO date lower bound on scheduled_at'),
    to: z.string().optional().describe('ISO date upper bound on scheduled_at'),
    limit: z.number().int().min(1).max(100).default(30).describe('Maximum results'),
  },
  handler: async ({ shop_id, status, platform, from, to, limit = 30 }) => {
    let query = supabase.from('posts').select(POST_COLUMNS).eq('shop_id', shop_id)
    if (status) query = query.eq('status', status)
    if (platform) query = query.eq('platform', platform)
    if (from) query = query.gte('scheduled_at', from)
    if (to) query = query.lte('scheduled_at', to)

    const { data, error } = await query
      .order('scheduled_at', { ascending: true, nullsFirst: false })
      .limit(limit)

    if (error) throw new Error(error.message)
    return text({ posts: data || [], count: (data || []).length })
  },
}

export const createPost = {
  name: 'create_post',
  description:
    'Create a post. With scheduled_at it is scheduled; without it, a draft. Instagram posts need a caption and a photo (or a product that has one). Pass a stable client_key to make a retry idempotent.',
  params: {
    shop_id: z.string().uuid().describe('The shop ID'),
    caption: z.string().default('').describe('The post caption'),
    platform: z.enum(POST_PLATFORMS).default('instagram').describe('instagram, tiktok or whatsapp'),
    scheduled_at: z
      .string()
      .optional()
      .describe('ISO date and time. Omit to save a draft.'),
    product_id: z.string().uuid().optional().describe('Link a product; its photo is used if no media is given'),
    media_urls: z
      .array(z.string())
      .optional()
      .describe('Public https image URLs, up to 10. The first is the cover.'),
    post_type: z.enum(POST_TYPES).optional().describe('Why the post exists'),
    client_key: z
      .string()
      .optional()
      .describe('Idempotency key. Reuse it when retrying so the post is not duplicated.'),
  },
  handler: async ({
    shop_id,
    caption = '',
    platform = 'instagram',
    scheduled_at,
    product_id,
    media_urls,
    post_type = 'custom',
    client_key,
  }) => {
    if (scheduled_at && Number.isNaN(Date.parse(scheduled_at))) {
      return fail('scheduled_at must be a valid ISO date')
    }

    let media = normalizeMediaUrls(media_urls)
    if (product_id) {
      const image = await productImage(shop_id, product_id)
      if (!image) return fail('That product was not found, or it has no photo')
      // ⚠️ The product photo is mirrored into media_url: the scheduler claims on
      // media_url, so a product-only post would read "Queued" and never go out.
      if (!media.length) media = [image]
    }

    const problem = validateSchedule({
      platform,
      caption,
      mediaUrls: media,
    })
    // A draft may be incomplete; only a scheduled post must pass the gate.
    if (scheduled_at && problem) return fail(problem)

    const row = {
      shop_id,
      platform,
      caption: String(caption || '').trim(),
      status: postStatusFor(scheduled_at),
      scheduled_at: scheduled_at ? new Date(scheduled_at).toISOString() : null,
      post_type,
      product_id: product_id || null,
      is_broadcast: false,
      // The assistant posts photos only; this tool does too. Reels are a video
      // upload path the MCP does not carry.
      media_type: 'image',
      audio: null,
      media_url: media[0] || null,
      media_urls: media.length ? media : null,
      client_key: client_key || crypto.randomUUID(),
    }

    const { data, error } = await supabase
      .from('posts')
      .insert(row)
      .select(POST_COLUMNS)
      .single()

    if (error) {
      if (error.code === '23505') {
        const { data: existing } = await supabase
          .from('posts')
          .select(POST_COLUMNS)
          .eq('shop_id', shop_id)
          .eq('client_key', row.client_key)
          .maybeSingle()
        if (existing) return text({ post: existing, duplicate: true })
      }
      throw new Error(error.message)
    }

    return text({ post: data })
  },
}

export const schedulePost = {
  name: 'schedule_post',
  description:
    'Set or change a post\'s scheduled time. Re-scheduling resets its publish attempts, so a fixed post can go out.',
  params: {
    shop_id: z.string().uuid().describe('The shop ID'),
    post_id: z.string().uuid().describe('The post ID'),
    scheduled_at: z.string().describe('ISO date and time in the future'),
    caption: z.string().optional().describe('Replace the caption while scheduling'),
  },
  handler: async ({ shop_id, post_id, scheduled_at, caption }) => {
    const when = new Date(scheduled_at)
    if (Number.isNaN(when.getTime())) return fail('scheduled_at must be a valid ISO date')

    const { data: post, error } = await supabase
      .from('posts')
      .select(POST_COLUMNS)
      .eq('id', post_id)
      .eq('shop_id', shop_id)
      .maybeSingle()

    if (error) throw new Error(error.message)
    if (!post) return fail('Post not found for this shop')
    if (post.ig_media_id || post.published_at) {
      return fail('That post has already been published')
    }

    let mediaUrl = post.media_url
    if (!mediaUrl && post.product_id) {
      const image = await productImage(shop_id, post.product_id)
      if (image) mediaUrl = image
    }

    const problem = validateSchedule({
      platform: post.platform,
      caption: caption ?? post.caption,
      mediaUrls: mediaUrl ? [mediaUrl] : [],
      mediaType: post.media_type,
    })
    if (problem) return fail(problem)

    const { data: updated, error: updateError } = await supabase
      .from('posts')
      .update({
        scheduled_at: when.toISOString(),
        ...(caption !== undefined ? { caption: String(caption).trim() } : {}),
        ...(mediaUrl && !post.media_url
          ? { media_url: mediaUrl, media_urls: post.media_urls || [mediaUrl] }
          : {}),
      })
      .eq('id', post_id)
      .eq('shop_id', shop_id)
      .select(POST_COLUMNS)
      .single()

    if (updateError) throw new Error(updateError.message)
    return text({ post: updated })
  },
}

export const publishPost = {
  name: 'publish_post',
  description:
    'Publish one post to Instagram now, through the same pipeline as the Queue. Requires a connected account and a Pro plan. Returns the Instagram media id, or the reason Instagram refused.',
  params: {
    shop_id: z.string().uuid().describe('The shop ID'),
    post_id: z.string().uuid().describe('The post ID'),
  },
  handler: async ({ shop_id, post_id }) => {
    const url = process.env.SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) return fail('Server is missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')

    let response
    try {
      response = await fetch(`${url}/functions/v1/instagram-publish`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          action: 'publish_for_shop',
          shop_id,
          post_id,
        }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      return fail(
        `Could not reach the publisher: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: body.error || `Publish failed (${response.status})`,
              code: body.code || 'upstream',
              retryable: Boolean(body.retryable),
            }),
          },
        ],
        isError: true,
      }
    }

    return text({
      ok: true,
      media_id: body.media_id ?? null,
      warning: body.warning ?? null,
    })
  },
}

export const postsTools = [listPosts, createPost, schedulePost, publishPost]
