import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import { TikTokConnector, guardWebSocketErrors, describeTikTokError } from '../src/connectors/tiktok.ts'
import { WebcastEvent, ControlEvent, TikTokLiveConnection, UserOfflineError } from 'tiktok-live-connector'

class FakeTikTokConnection {
  constructor(username) {
    this.username = username
    this.listeners = new Map()
    this.disconnected = false
  }

  on(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, [])
    }
    this.listeners.get(event).push(handler)
  }

  emit(event, data) {
    const handlers = this.listeners.get(event) || []
    for (const h of handlers) h(data)
  }

  async connect() {
    return {
      roomInfo: {
        owner: { nickname: 'Streamer', display_id: this.username },
        user_count: 50,
        like_count: 120,
      },
    }
  }

  disconnect() {
    this.disconnected = true
  }
}

test('tiktok reconnects after STREAM_END instead of staying idle', async () => {
  const chats = []
  let fakeConn = null
  const connector = new TikTokConnector({
    onChat: (payload) => chats.push(payload),
    connectionFactory: (username) => {
      fakeConn = new FakeTikTokConnection(username)
      return fakeConn
    },
  })

  let reconnects = 0
  try {
    connector.start('@mycreator')
    await new Promise((resolve) => setTimeout(resolve, 20))
    connector.scheduleReconnect = () => { reconnects++ }

    fakeConn.emit(WebcastEvent.STREAM_END)
    assert.equal(reconnects, 1)
    assert.equal(connector.getStatus().running, false)
  } finally {
    connector.stop()
  }
})

test('tiktok memutus koneksi lama saat username dikosongkan', async () => {
  let fakeConn = null
  const connector = new TikTokConnector({
    onChat: () => {},
    connectionFactory: (username) => {
      fakeConn = new FakeTikTokConnection(username)
      return fakeConn
    },
  })

  try {
    connector.start('@mycreator')
    await new Promise((resolve) => setTimeout(resolve, 20))
    connector.start('   ')
    assert.equal(fakeConn.disconnected, true)
    assert.equal(connector.getStatus().running, false)
    assert.equal(connector.getStatus().lastError, 'TikTok username is required')
  } finally {
    connector.stop()
  }
})

test('tiktok connector forwards chat and room stats correctly', async () => {
  const chats = []
  const statsUpdates = []
  const topViewersList = []
  const followers = []
  const joins = []
  let fakeConn = null

  const connector = new TikTokConnector({
    onChat: (payload) => chats.push(payload),
    onTopViewers: (viewers) => topViewersList.push(viewers),
    onFollower: (payload) => followers.push(payload),
    onJoin: (payload) => joins.push(payload),
    onStats: (stats) => statsUpdates.push(stats),
    connectionFactory: (username) => {
      fakeConn = new FakeTikTokConnection(username)
      return fakeConn
    },
  })

  try {
    connector.start('@mycreator')
    await new Promise((resolve) => setTimeout(resolve, 20))

    const status = connector.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.isLive, true)
    assert.equal(statsUpdates.length >= 1, true)
    assert.equal(statsUpdates[0].username, '@mycreator')
    assert.equal(statsUpdates[0].viewerCount, 50)

    // Emit CHAT
    fakeConn.emit(WebcastEvent.CHAT, {
      msgId: 'tt_123',
      content: 'Halo TikTok!',
      user: {
        nickname: 'Viewer1',
        avatarThumb: { urlList: ['https://example.com/tt-avatar.jpg'] },
        verified: true,
        badgeList: [{ sceneType: 8, privilegeLogExtra: { level: '12' } }],
      },
      userIdentity: { isModeratorOfAnchor: true, isSubscriberOfAnchor: true },
    })

    assert.equal(chats.length, 1)
    assert.equal(chats[0].id, 'tt_123')
    assert.equal(chats[0].author, 'Viewer1')
    assert.equal(chats[0].message, 'Halo TikTok!')
    assert.equal(chats[0].platform, 'tiktok')
    assert.equal(chats[0].avatar, 'https://example.com/tt-avatar.jpg')
    assert.deepEqual(chats[0].badges, [
      { type: 'mod', label: 'MOD' },
      { type: 'sub', label: 'SUB' },
      { type: 'gifter', label: 'LV.12' },
      { type: 'verified', label: '✓' },
    ])

    // Emit LIKE & ROOM_USER (with ranks), FOLLOW, MEMBER
    fakeConn.emit(WebcastEvent.LIKE, { total: 130 })
    fakeConn.emit(WebcastEvent.ROOM_USER, {
      total: 60,
      ranks: [{ rank: 1, score: '900', user: { nickname: 'Sultan', avatarThumb: { urlList: ['https://example.com/s.jpg'] } } }],
    })
    fakeConn.emit(WebcastEvent.FOLLOW, { common: { msgId: 'fl_1' }, user: { nickname: 'Follower1' } })
    fakeConn.emit(WebcastEvent.MEMBER, { common: { msgId: 'mb_1' }, user: { nickname: 'Joiner1' } })
    assert.equal(statsUpdates.some((s) => s.likeCount === 130), true)
    assert.equal(statsUpdates.some((s) => s.viewerCount === 60), true)
    assert.equal(topViewersList.length, 1)
    assert.equal(topViewersList[0][0].author, 'Sultan')
    assert.equal(topViewersList[0][0].score, 900)
    assert.equal(followers[0].author, 'Follower1')
    assert.equal(joins[0].author, 'Joiner1')

    // Emit STREAM_END
    fakeConn.emit(WebcastEvent.STREAM_END)
    assert.equal(connector.getStatus().running, false)
    assert.equal(connector.getStatus().isLive, false)
  } finally {
    connector.stop()
    assert.equal(fakeConn?.disconnected, true)
  }
})

test('TikTokConnector extracts common.msgId, disables processInitialData, and ignores stale old connection events', async () => {
  const chats = []
  const factoryCalls = []
  const conns = []
  const connector = new TikTokConnector({
    onChat: (payload) => chats.push(payload),
    connectionFactory: (username, opts) => {
      factoryCalls.push({ username, opts })
      const c = new FakeTikTokConnection(username)
      conns.push(c)
      return c
    },
  })

  try {
    connector.start('first')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(factoryCalls[0].opts?.processInitialData, false)

    // Restart with second connection while keeping ref to first
    connector.start('second')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(conns.length, 2)

    // Stale events from old connection must be completely ignored
    conns[0].emit(WebcastEvent.CHAT, { common: { msgId: 'stale_1' }, content: 'old', user: { nickname: 'Old' } })
    conns[0].emit(ControlEvent.DISCONNECTED)
    assert.equal(chats.length, 0)
    assert.equal(connector.getStatus().running, true)

    // Real WebcastChatMessage common.msgId on active connection
    conns[1].emit(WebcastEvent.CHAT, { common: { msgId: 'proto_999' }, content: 'baru', user: { nickname: 'New' } })
    assert.equal(chats.length, 1)
    assert.equal(chats[0].id, 'proto_999')
  } finally {
    connector.stop()
  }
})

test('canary: tiktok-live-connector masih punya _wsClientProvider (dipakai guard WebSocket)', () => {
  const conn = new TikTokLiveConnection('canary_user', { processInitialData: false })
  assert.equal(typeof conn._wsClientProvider, 'function',
    'Field internal hilang setelah upgrade library: guardWebSocketErrors tidak aktif lagi')
  assert.equal(guardWebSocketErrors(conn), true)
})

test('guard menyerap error kedua dari WebSocket (pola once(error) milik library)', () => {
  const conn = { _wsClientProvider: () => new EventEmitter() }
  const unguardedWs = conn._wsClientProvider()
  unguardedWs.once('error', () => {})
  unguardedWs.emit('error', new Error('first'))
  assert.throws(() => unguardedWs.emit('error', new Error('second')), /second/)

  guardWebSocketErrors(conn)
  const ws = conn._wsClientProvider({})
  let libraryCaught = 0
  ws.once('error', () => { libraryCaught++ })
  assert.doesNotThrow(() => {
    ws.emit('error', new Error('first'))
    ws.emit('error', new Error('second'))
  })
  assert.equal(libraryCaught, 1)
})

test('Bun ws: handshake ditolak tidak menghasilkan uncaught error saat guard aktif', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response('nope', { status: 403 }) })
  const uncaught = []
  const onUncaught = (err) => uncaught.push(err)
  process.on('uncaughtException', onUncaught)
  try {
    const conn = { _wsClientProvider: () => new WebSocket(`ws://127.0.0.1:${server.port}/`) }
    guardWebSocketErrors(conn)
    const ws = conn._wsClientProvider({})
    const firstError = await new Promise((resolve) => {
      ws.once('error', resolve)
      ws.once('close', () => ws.removeAllListeners())
    })
    await new Promise((r) => setTimeout(r, 200))
    assert.match(describeTikTokError(firstError), /Expected 101 status code/)
    assert.equal(uncaught.length, 0)
  } finally {
    process.off('uncaughtException', onUncaught)
    server.stop(true)
  }
})

test('describeTikTokError membaca ErrorEvent dan wrapper { info, exception }', () => {
  const errorEventLike = Object.create({ message: 'WebSocket failed: Expected 101 status code' })
  assert.equal(describeTikTokError(errorEventLike), 'WebSocket failed: Expected 101 status code')
  assert.equal(
    describeTikTokError({ info: 'Error while connecting', exception: errorEventLike }),
    'Error while connecting: WebSocket failed: Expected 101 status code',
  )
  assert.equal(describeTikTokError(new Error('boom')), 'boom')
})

test('user offline: status jelas dan tetap auto-reconnect', async () => {
  let reconnects = 0
  const connector = new TikTokConnector({
    onChat: () => {},
    connectionFactory: (username) => {
      const c = new FakeTikTokConnection(username)
      c.connect = async () => { throw new UserOfflineError("The requested user isn't online :(") }
      return c
    },
  })
  connector.scheduleReconnect = () => { reconnects++ }
  try {
    connector.start('@offline')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(connector.getStatus().running, false)
    assert.equal(connector.getStatus().lastError, "The requested user isn't online :(")
    assert.equal(reconnects, 1)
  } finally {
    connector.stop()
  }
})
