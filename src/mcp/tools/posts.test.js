import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  normalizeMediaUrls,
  postStatusFor,
  validateSchedule,
  publishPost,
} from './posts.js'

/**
 * The post tools' contracts. The handlers that touch Supabase are exercised
 * live (a throwaway draft), because a chainable mock only proves the mock; these
 * cover the rules a caller can get wrong.
 */

describe('normalizeMediaUrls', () => {
  it('keeps https, dedupes, and drops anything Instagram cannot fetch', () => {
    expect(
      normalizeMediaUrls([
        'https://a/1.jpg',
        'http://insecure/2.jpg',
        'blob:https://x/3',
        '   ',
        'https://a/1.jpg',
        null,
      ])
    ).toEqual(['https://a/1.jpg'])
  })

  it('caps at ten photos', () => {
    const many = Array.from({ length: 14 }, (_, i) => `https://a/${i}.jpg`)
    expect(normalizeMediaUrls(many)).toHaveLength(10)
  })

  it('handles a missing list', () => {
    expect(normalizeMediaUrls(undefined)).toEqual([])
    expect(normalizeMediaUrls(null)).toEqual([])
  })
})

describe('validateSchedule', () => {
  const base = { platform: 'instagram', caption: 'Sale today', mediaUrls: ['https://a/1.jpg'] }

  it('accepts a complete Instagram post', () => {
    expect(validateSchedule(base)).toBeNull()
  })

  it('refuses an Instagram post with no photo', () => {
    expect(validateSchedule({ ...base, mediaUrls: [] })).toMatch(/needs at least one photo/)
  })

  it('refuses a post with no caption', () => {
    expect(validateSchedule({ ...base, caption: '   ' })).toMatch(/needs a caption/)
  })

  it('allows a TikTok or WhatsApp entry without a photo', () => {
    expect(validateSchedule({ ...base, platform: 'tiktok', mediaUrls: [] })).toBeNull()
    expect(validateSchedule({ ...base, platform: 'whatsapp', mediaUrls: [] })).toBeNull()
  })

  it('does not require a caption on a Story', () => {
    expect(
      validateSchedule({ ...base, caption: '', mediaType: 'stories' })
    ).toBeNull()
  })

  it('refuses an unknown platform', () => {
    expect(validateSchedule({ ...base, platform: 'myspace' })).toMatch(/platform/)
  })
})

describe('postStatusFor', () => {
  it('is a draft without a time and scheduled with one', () => {
    expect(postStatusFor(undefined)).toBe('draft')
    expect(postStatusFor(null)).toBe('draft')
    expect(postStatusFor('2026-12-05T09:00:00Z')).toBe('scheduled')
  })
})

describe('publish_post', () => {
  const originalUrl = process.env.SUPABASE_URL
  const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example.supabase.co'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key'
  })

  afterEach(() => {
    process.env.SUPABASE_URL = originalUrl
    process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey
    vi.restoreAllMocks()
  })

  it('posts to the publish_for_shop action with the service key', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, media_id: '1789' }), { status: 200 })
    )

    const result = await publishPost.handler({
      shop_id: 'a24f64a5-cd51-4bce-b31b-76fc73355c16',
      post_id: '11111111-1111-4111-8111-111111111111',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://example.supabase.co/functions/v1/instagram-publish')
    expect(init.headers.authorization).toBe('Bearer service-key')
    expect(JSON.parse(init.body)).toEqual({
      action: 'publish_for_shop',
      shop_id: 'a24f64a5-cd51-4bce-b31b-76fc73355c16',
      post_id: '11111111-1111-4111-8111-111111111111',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toContain('1789')
  })

  it('surfaces a refusal with its code instead of a generic failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'This post has already been published.', code: 'already_published' }),
        { status: 409 }
      )
    )

    const result = await publishPost.handler({
      shop_id: 'a24f64a5-cd51-4bce-b31b-76fc73355c16',
      post_id: '11111111-1111-4111-8111-111111111111',
    })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('already_published')
    expect(result.content[0].text).toContain('already been published')
  })

  it('does not call the network when the server has no credentials', async () => {
    delete process.env.SUPABASE_URL
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    const result = await publishPost.handler({
      shop_id: 'a24f64a5-cd51-4bce-b31b-76fc73355c16',
      post_id: '11111111-1111-4111-8111-111111111111',
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.isError).toBe(true)
  })
})
