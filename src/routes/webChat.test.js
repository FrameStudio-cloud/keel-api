import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Hono } from 'hono'

/**
 * Website chat: the public endpoint a widget on any site posts visitor messages
 * to, and reads replies from.
 *
 * The properties that matter: the visitor cannot choose the shop, cannot post to
 * a switched-off widget, cannot exceed the per-visitor budget, and every failure
 * is a refusal rather than a row that looks sent.
 */

const h = vi.hoisted(() => ({
  calls: [],
  web_chat_config: { data: { enabled: true, welcome_message: 'Hi from Kikoi' }, error: null },
  store_settings: { data: { store_name: 'Kikoi Shop' }, error: null },
  conversationFind: { data: null, error: null },
  conversationInsert: {
    data: { id: 'conv-new', customer_name: null, unread_count: 0 },
    error: null,
  },
  conversationUpdate: { error: null },
  messageInsert: { data: { id: 'msg-1', created_at: '2026-12-18T10:00:00.000Z' }, error: null },
  threadMessages: { data: [], error: null },
}))

function nextConversationFind() {
  if (Array.isArray(h.conversationFind)) {
    return h.conversationFind.length > 1 ? h.conversationFind.shift() : h.conversationFind[0]
  }
  return h.conversationFind
}

vi.mock('../db.js', () => ({
  supabase: {
    from: (table) => {
      if (table === 'web_chat_config') {
        return {
          select: (cols) => ({
            eq: (col, val) => ({
              maybeSingle: () => {
                h.calls.push({ table, op: 'select', cols, filters: [[col, val]] })
                return Promise.resolve(h.web_chat_config)
              },
            }),
          }),
        }
      }
      if (table === 'store_settings') {
        return {
          select: (cols) => ({
            eq: (col, val) => ({
              maybeSingle: () => {
                h.calls.push({ table, op: 'select', cols, filters: [[col, val]] })
                return Promise.resolve(h.store_settings)
              },
            }),
          }),
        }
      }
      if (table === 'whatsapp_conversations') {
        return {
          select: (cols) => {
            const filters = []
            const q = {
              eq: (col, val) => {
                filters.push([col, val])
                return q
              },
              maybeSingle: () => {
                h.calls.push({ table, op: 'select', cols, filters })
                return Promise.resolve(nextConversationFind())
              },
            }
            return q
          },
          insert: (payload) => {
            h.calls.push({ table, op: 'insert', payload })
            return {
              select: () => ({ single: () => Promise.resolve(h.conversationInsert) }),
            }
          },
          update: (payload) => {
            const filters = []
            const q = {
              eq: (col, val) => {
                filters.push([col, val])
                return q
              },
              then: (resolve, reject) => {
                h.calls.push({ table, op: 'update', payload, filters })
                return Promise.resolve(h.conversationUpdate).then(resolve, reject)
              },
            }
            return q
          },
        }
      }
      if (table === 'whatsapp_messages') {
        return {
          select: (cols) => {
            const rec = { table, op: 'select', cols, filters: [] }
            const q = {
              eq: (col, val) => {
                rec.filters.push([col, val])
                return q
              },
              order: (col, opts) => {
                rec.order = [col, opts?.ascending]
                return q
              },
              limit: (n) => {
                rec.limit = n
                return {
                  then: (resolve, reject) => {
                    h.calls.push(rec)
                    return Promise.resolve(h.threadMessages).then(resolve, reject)
                  },
                }
              },
            }
            return q
          },
          insert: (payload) => {
            h.calls.push({ table, op: 'insert', payload })
            return { select: () => ({ single: () => Promise.resolve(h.messageInsert) }) }
          },
        }
      }
      return {}
    },
  },
}))

const { webChatRoutes } = await import('./webChat.js')

const SHOP = 'a24f64a5-cd51-4bce-b31b-76fc73355c16'
const OTHER_SHOP = '11111111-2222-3333-4444-555555555555'
const VISITOR = 'visitor_abc12345'

function makeApp(shopId = SHOP) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('shopId', shopId)
    c.set('siteId', '22222222-3333-4444-5555-666666666666')
    await next()
  })
  app.route('/api/chat/widget', webChatRoutes)
  return app
}

function post(app, body, shopId = SHOP) {
  return makeApp(shopId).request('/api/chat/widget/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? { visitor_id: VISITOR, message: 'Hello' }),
  })
}

function reads(table) {
  return h.calls.filter((c) => c.table === table && c.op === 'select')
}
function writes(table, op) {
  return h.calls.filter((c) => c.table === table && c.op === op)
}

beforeEach(() => {
  h.calls.length = 0
  h.web_chat_config = { data: { enabled: true, welcome_message: 'Hi from Kikoi' }, error: null }
  h.store_settings = { data: { store_name: 'Kikoi Shop' }, error: null }
  h.conversationFind = { data: null, error: null }
  h.conversationInsert = {
    data: { id: 'conv-new', customer_name: null, unread_count: 0 },
    error: null,
  }
  h.conversationUpdate = { error: null }
  h.messageInsert = { data: { id: 'msg-1', created_at: '2026-12-18T10:00:00.000Z' }, error: null }
  h.threadMessages = { data: [], error: null }
})

describe('GET /api/chat/widget (config)', () => {
  it('returns the switch, greeting and shop name for the token shop', async () => {
    const res = await makeApp().request('/api/chat/widget')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      enabled: true,
      welcome_message: 'Hi from Kikoi',
      shop_name: 'Kikoi Shop',
    })
    expect(reads('web_chat_config')[0].filters).toEqual([['shop_id', SHOP]])
  })

  it('reports disabled with the default greeting when no config row exists', async () => {
    h.web_chat_config = { data: null, error: null }
    const res = await makeApp().request('/api/chat/widget')
    expect(await res.json()).toEqual({
      enabled: false,
      welcome_message: 'Hi! How can we help you today?',
      shop_name: 'Kikoi Shop',
    })
  })

  it('is a 500 on a config read failure, not a silent "disabled"', async () => {
    h.web_chat_config = { data: null, error: { message: 'boom' } }
    const res = await makeApp().request('/api/chat/widget')
    expect(res.status).toBe(500)
    expect((await res.json()).error).not.toMatch(/boom/)
  })
})

describe('POST /messages validation', () => {
  it.each([
    ['missing visitor_id', { message: 'Hello' }, /visitor_id/],
    ['malformed visitor_id', { visitor_id: 'short', message: 'Hello' }, /visitor_id/],
    ['missing message', { visitor_id: VISITOR }, /message/],
    ['blank message', { visitor_id: VISITOR, message: '   ' }, /message/],
    ['too long a message', { visitor_id: VISITOR, message: 'x'.repeat(2001) }, /message/],
    ['too long a name', { visitor_id: VISITOR, message: 'Hello', name: 'x'.repeat(81) }, /name/],
  ])('refuses %s before writing anything', async (_label, body, pattern) => {
    const res = await post(makeApp(), body)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(pattern)
    expect(writes('whatsapp_conversations', 'insert')).toHaveLength(0)
    expect(writes('whatsapp_messages', 'insert')).toHaveLength(0)
  })

  it('refuses an invalid JSON body', async () => {
    const res = await makeApp().request('/api/chat/widget/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    })
    expect(res.status).toBe(400)
  })

  it('refuses when website chat is switched off or unconfigured', async () => {
    h.web_chat_config = { data: { enabled: false, welcome_message: 'Hi' }, error: null }
    const off = await post(makeApp(), { visitor_id: VISITOR, message: 'Hello' })
    expect(off.status).toBe(403)
    expect((await off.json()).error).toMatch(/not switched on/i)

    h.web_chat_config = { data: null, error: null }
    const missing = await post(makeApp(), { visitor_id: VISITOR, message: 'Hello' })
    expect(missing.status).toBe(403)
    expect(writes('whatsapp_conversations', 'insert')).toHaveLength(0)
  })
})

describe('POST /messages writes an Inbox conversation', () => {
  it('creates the conversation for a new visitor and stores the inbound message', async () => {
    const res = await post(makeApp(), {
      visitor_id: VISITOR,
      message: '  Hello there  ',
      name: 'Amina',
      shop_id: OTHER_SHOP,
      channel: 'whatsapp',
      direction: 'outbound',
      status: 'answered',
    })

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({
      ok: true,
      message: { id: 'msg-1', created_at: '2026-12-18T10:00:00.000Z' },
    })

    expect(reads('whatsapp_conversations')[0].filters).toEqual([
      ['shop_id', SHOP],
      ['channel', 'web'],
      ['web_visitor_id', VISITOR],
    ])
    expect(writes('whatsapp_conversations', 'insert')[0].payload).toEqual({
      shop_id: SHOP,
      channel: 'web',
      web_visitor_id: VISITOR,
      customer_name: 'Amina',
      mode: 'human',
    })
    expect(writes('whatsapp_messages', 'insert')[0].payload).toEqual({
      conversation_id: 'conv-new',
      shop_id: SHOP,
      channel: 'web',
      direction: 'inbound',
      sender: 'customer',
      body: 'Hello there',
    })
    const update = writes('whatsapp_conversations', 'update')[0]
    expect(update.filters).toEqual([
      ['id', 'conv-new'],
      ['shop_id', SHOP],
    ])
    expect(update.payload).toMatchObject({
      last_message_preview: 'Hello there',
      unread_count: 1,
      customer_name: 'Amina',
    })
  })

  it('reuses an existing conversation and increments its unread count', async () => {
    h.conversationFind = {
      data: { id: 'conv-old', customer_name: 'Amina', unread_count: 2 },
      error: null,
    }
    const res = await post(makeApp(), { visitor_id: VISITOR, message: 'Second question' })

    expect(res.status).toBe(201)
    expect(writes('whatsapp_conversations', 'insert')).toHaveLength(0)
    expect(writes('whatsapp_messages', 'insert')[0].payload.conversation_id).toBe('conv-old')
    const update = writes('whatsapp_conversations', 'update')[0]
    expect(update.payload.unread_count).toBe(3)
    expect(update.payload).not.toHaveProperty('customer_name')
  })

  it('adds a name to an existing unnamed conversation', async () => {
    h.conversationFind = {
      data: { id: 'conv-old', customer_name: null, unread_count: 0 },
      error: null,
    }
    await post(makeApp(), { visitor_id: VISITOR, message: 'Hi', name: 'Brian' })
    expect(writes('whatsapp_conversations', 'update')[0].payload.customer_name).toBe('Brian')
  })

  it('joins the conversation when two first messages race on the unique key', async () => {
    h.conversationFind = [
      { data: null, error: null },
      { data: { id: 'conv-raced', customer_name: null, unread_count: 4 }, error: null },
    ]
    h.conversationInsert = { data: null, error: { code: '23505', message: 'duplicate key' } }

    const res = await post(makeApp(), { visitor_id: VISITOR, message: 'Hello' })

    expect(res.status).toBe(201)
    expect(reads('whatsapp_conversations')).toHaveLength(2)
    expect(writes('whatsapp_messages', 'insert')[0].payload.conversation_id).toBe('conv-raced')
    expect(writes('whatsapp_conversations', 'update')[0].payload.unread_count).toBe(5)
  })

  it('does not leak database detail when a write fails', async () => {
    h.messageInsert = { data: null, error: { message: 'permission denied for table whatsapp_messages' } }
    const res = await post(makeApp(), { visitor_id: VISITOR, message: 'Hello' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).not.toMatch(/permission denied|whatsapp_messages/)
  })

  it('still succeeds when only the conversation preview update fails', async () => {
    h.conversationUpdate = { error: { message: 'update failed' } }
    const res = await post(makeApp(), { visitor_id: VISITOR, message: 'Hello' })
    expect(res.status).toBe(201)
  })
})

describe('budget', () => {
  it('refuses a visitor who sends more than 12 messages in a minute', async () => {
    const rateShop = '99999999-8888-7777-6666-555555555551'
    h.conversationFind = {
      data: { id: 'conv-rate', customer_name: null, unread_count: 0 },
      error: null,
    }
    for (let i = 0; i < 12; i += 1) {
      const ok = await post(makeApp(rateShop), { visitor_id: 'visitor_rate_1', message: `Hi ${i}` })
      expect(ok.status).toBe(201)
    }
    const limited = await post(makeApp(rateShop), { visitor_id: 'visitor_rate_1', message: 'One more' })
    expect(limited.status).toBe(429)
    expect(writes('whatsapp_messages', 'insert')).toHaveLength(12)
  })
})

describe('GET /messages (visitor thread)', () => {
  it('returns an empty thread when the visitor has never written', async () => {
    const res = await makeApp().request(`/api/chat/widget/messages?visitor_id=${VISITOR}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ messages: [] })
  })

  it('refuses a missing or malformed visitor_id', async () => {
    const missing = await makeApp().request('/api/chat/widget/messages')
    expect(missing.status).toBe(400)
    const bad = await makeApp().request('/api/chat/widget/messages?visitor_id=short')
    expect(bad.status).toBe(400)
  })

  it('returns the thread oldest-first, scoped to the token shop', async () => {
    h.conversationFind = {
      data: { id: 'conv-old', customer_name: null, unread_count: 0 },
      error: null,
    }
    h.threadMessages = {
      data: [
        { id: 'm2', direction: 'outbound', sender: 'shop', body: 'Reply', media_url: null, created_at: 't2' },
        { id: 'm1', direction: 'inbound', sender: 'customer', body: 'Hi', media_url: null, created_at: 't1' },
      ],
      error: null,
    }

    const res = await makeApp().request(`/api/chat/widget/messages?visitor_id=${VISITOR}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.messages.map((m) => m.id)).toEqual(['m1', 'm2'])

    const select = reads('whatsapp_messages')[0]
    expect(select.filters).toEqual([
      ['conversation_id', 'conv-old'],
      ['shop_id', SHOP],
    ])
    expect(select.order).toEqual(['created_at', false])
    expect(select.limit).toBe(200)
  })

  it('is a 500 when the thread read fails', async () => {
    h.conversationFind = { data: { id: 'conv-old', customer_name: null, unread_count: 0 }, error: null }
    h.threadMessages = { data: null, error: { message: 'boom' } }
    const res = await makeApp().request(`/api/chat/widget/messages?visitor_id=${VISITOR}`)
    expect(res.status).toBe(500)
    expect((await res.json()).error).not.toMatch(/boom/)
  })
})
