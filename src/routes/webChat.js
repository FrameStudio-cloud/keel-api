import { Hono } from 'hono'
import { z } from 'zod'
import { supabase } from '../db.js'
import { shopIdOf, rateLimit } from '../auth.js'

export const webChatRoutes = new Hono()

/**
 * Website chat: the endpoint a chat widget on ANY site posts visitor messages
 * to, and reads the shop's replies from.
 *
 * Two routes, one credential:
 *
 *   GET  /api/chat/widget          config: enabled, welcome message, shop name
 *   POST /api/chat/widget/messages visitor sends a message        (scope: chat)
 *   GET  /api/chat/widget/messages visitor polls their own thread (scope: read)
 *
 * Rules this file keeps:
 *
 *   1. `shop_id` comes from the token, never the body. The token also means a
 *      visitor cannot reach another shop's thread by guessing an id: the lookup
 *      is always scoped to `shop_idOf(c)` AND `visitor_id`.
 *   2. A visitor message becomes a normal Inbox conversation row
 *      (`channel = 'web'`, identity `web_visitor_id`) so the shop answers it from
 *      the Inbox beside WhatsApp / Telegram / Instagram. No second inbox engine.
 *   3. The route fails closed when web chat is switched off, and a failed config
 *      read is a 500, never a silent "off" or silent acceptance.
 *   4. Visitor input is validated and bounded BEFORE any write; the credential
 *      ships in the site's public JavaScript, so both the shop and the visitor
 *      are budgeted (60/min per shop, 12/min per visitor).
 */

const DEFAULT_WELCOME = 'Hi! How can we help you today?'
const VISITOR_ID = /^[A-Za-z0-9_-]{8,80}$/
const MAX_THREAD = 200

const messageSchema = z.object({
  visitor_id: z
    .string()
    .trim()
    .regex(VISITOR_ID, 'visitor_id must be 8-80 letters, numbers, _ or -'),
  message: z.string().trim().min(1, 'a message is required').max(2000, 'message is too long'),
  name: z.string().trim().max(80, 'name is too long').optional(),
})

function firstIssue(error) {
  const issue = error.issues?.[0]
  return {
    field: issue?.path?.join('.') || 'body',
    message: issue?.message || 'is invalid',
  }
}

async function readConfig(shopId) {
  const { data, error } = await supabase
    .from('web_chat_config')
    .select('enabled, welcome_message')
    .eq('shop_id', shopId)
    .maybeSingle()
  if (error) return { config: null, error }
  return { config: data || null, error: null }
}

function findConversation(shopId, visitorId) {
  return supabase
    .from('whatsapp_conversations')
    .select('id, customer_name, unread_count')
    .eq('shop_id', shopId)
    .eq('channel', 'web')
    .eq('web_visitor_id', visitorId)
    .maybeSingle()
}

webChatRoutes.get('/', async (c) => {
  const shopId = shopIdOf(c)

  const { config, error } = await readConfig(shopId)
  if (error) {
    console.error('[web-chat] config read failed:', error.message)
    return c.json({ error: 'Could not load website chat' }, 500)
  }

  const { data: settings, error: settingsError } = await supabase
    .from('store_settings')
    .select('store_name')
    .eq('shop_id', shopId)
    .maybeSingle()
  if (settingsError) {
    console.error('[web-chat] shop name read failed:', settingsError.message)
    return c.json({ error: 'Could not load website chat' }, 500)
  }

  return c.json({
    enabled: config?.enabled === true,
    welcome_message: config?.welcome_message || DEFAULT_WELCOME,
    shop_name: settings?.store_name || 'our shop',
  })
})

webChatRoutes.post('/messages', async (c) => {
  const shopId = shopIdOf(c)

  if (!rateLimit(`webchat:${shopId}`, 60, 60_000)) {
    return c.json({ error: 'Too many messages. Try again in a minute.' }, 429)
  }

  let body
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  // zod strips unknown keys, so shop_id / channel / status in the body cannot
  // reach a row. Every column written below is named explicitly.
  const parsed = messageSchema.safeParse(body ?? {})
  if (!parsed.success) {
    const { field, message } = firstIssue(parsed.error)
    return c.json({ error: `Invalid ${field}: ${message}` }, 400)
  }
  const { visitor_id: visitorId, message, name } = parsed.data

  if (!rateLimit(`webchat:${shopId}:${visitorId}`, 12, 60_000)) {
    return c.json({ error: 'Too many messages. Try again in a minute.' }, 429)
  }

  const { config, error: configError } = await readConfig(shopId)
  if (configError) {
    console.error('[web-chat] config read failed:', configError.message)
    return c.json({ error: 'Could not send your message right now' }, 500)
  }
  if (!config || config.enabled !== true) {
    return c.json({ error: 'Website chat is not switched on for this shop' }, 403)
  }

  const cleanName = name ? name.trim() || null : null
  let conversation = null
  let existing = await findConversation(shopId, visitorId)
  if (existing.error) {
    console.error('[web-chat] conversation lookup failed:', existing.error.message)
    return c.json({ error: 'Could not send your message' }, 500)
  }
  conversation = existing.data

  if (!conversation) {
    const { data: created, error: insertError } = await supabase
      .from('whatsapp_conversations')
      .insert({
        shop_id: shopId,
        channel: 'web',
        web_visitor_id: visitorId,
        customer_name: cleanName,
        mode: 'human',
      })
      .select('id, customer_name, unread_count')
      .single()

    if (insertError?.code === '23505') {
      // Two tabs sent the first message at the same moment; the other one created
      // the row and this message joins it rather than failing.
      existing = await findConversation(shopId, visitorId)
      if (existing.error || !existing.data) {
        console.error('[web-chat] conversation reread failed:', existing.error?.message)
        return c.json({ error: 'Could not send your message' }, 500)
      }
      conversation = existing.data
    } else if (insertError || !created) {
      console.error('[web-chat] conversation insert failed:', insertError?.message)
      return c.json({ error: 'Could not send your message' }, 500)
    } else {
      conversation = created
    }
  }

  const { data: saved, error: messageError } = await supabase
    .from('whatsapp_messages')
    .insert({
      conversation_id: conversation.id,
      shop_id: shopId,
      channel: 'web',
      direction: 'inbound',
      sender: 'customer',
      body: message,
    })
    .select('id, created_at')
    .single()

  if (messageError || !saved) {
    console.error('[web-chat] message insert failed:', messageError?.message)
    return c.json({ error: 'Could not send your message' }, 500)
  }

  const patch = {
    last_message_at: new Date().toISOString(),
    last_message_preview: message.slice(0, 160),
    unread_count: (conversation.unread_count || 0) + 1,
  }
  if (cleanName && !conversation.customer_name) patch.customer_name = cleanName

  const { error: conversationError } = await supabase
    .from('whatsapp_conversations')
    .update(patch)
    .eq('id', conversation.id)
    .eq('shop_id', shopId)

  // The message itself is stored; a failed preview/unread update is worth a log,
  // not a failed send the visitor would retry into a duplicate.
  if (conversationError) {
    console.error('[web-chat] conversation update failed:', conversationError.message)
  }

  return c.json({ ok: true, message: { id: saved.id, created_at: saved.created_at } }, 201)
})

webChatRoutes.get('/messages', async (c) => {
  const shopId = shopIdOf(c)
  const visitorId = String(c.req.query('visitor_id') || '').trim()
  if (!VISITOR_ID.test(visitorId)) {
    return c.json({ error: 'Invalid visitor_id' }, 400)
  }

  if (!rateLimit(`webchat-read:${shopId}:${visitorId}`, 90, 60_000)) {
    return c.json({ error: 'Too many requests' }, 429)
  }

  const { data: conversation, error: conversationError } = await findConversation(
    shopId,
    visitorId
  )
  if (conversationError) {
    console.error('[web-chat] thread lookup failed:', conversationError.message)
    return c.json({ error: 'Could not load this chat' }, 500)
  }
  if (!conversation) return c.json({ messages: [] })

  const { data, error } = await supabase
    .from('whatsapp_messages')
    .select('id, direction, sender, body, media_url, created_at')
    .eq('conversation_id', conversation.id)
    .eq('shop_id', shopId)
    .order('created_at', { ascending: false })
    .limit(MAX_THREAD)

  if (error) {
    console.error('[web-chat] thread read failed:', error.message)
    return c.json({ error: 'Could not load this chat' }, 500)
  }

  // Newest N fetched, returned oldest-first so a widget appends naturally.
  return c.json({ messages: (data || []).slice().reverse() })
})
