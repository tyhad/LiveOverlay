import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChatHub } from '../src/chat-hub.ts'
import { ConnectorManager } from '../src/connectors/manager.ts'
import { WebcastEvent } from 'tiktok-live-connector'

class FakeTikTokConnection {
  constructor(username) {
    this.username = username
    this.listeners = new Map()
    this.disconnected = false
  }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, [])
    this.listeners.get(event).push(handler)
  }

  emit(event, data) {
    const handlers = this.listeners.get(event) || []
    for (const h of handlers) h(data)
  }

  async connect() {
    return { roomInfo: { user_count: 10 } }
  }

  disconnect() {
    this.disconnected = true
  }
}

class FakeTwitchSocket {
  constructor() {
    this.readyState = 0
    this.listeners = new Map()
    this.closed = false
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }

  emit(type, ev = {}) {
    for (const fn of this.listeners.get(type) || []) fn(ev)
  }

  send() {}

  close() {
    this.closed = true
    this.readyState = 3
    this.emit('close', {})
  }
}

test('connector manager runs TikTok, YouTube, and Twitch concurrently and independently', async () => {
  const hub = new ChatHub()
  let fakeTikTok = null
  let fakeTwitch = null
  let youtubeChatCalls = 0

  const fakeFetch = async (url) => {
    const urlStr = String(url)
    if (urlStr.includes('/videos')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            snippet: { title: 'Live Stream' },
            liveStreamingDetails: { concurrentViewers: '500', activeLiveChatId: 'yt_chat_1' },
          }],
        }),
      }
    }
    if (urlStr.includes('/liveChat/messages')) {
      youtubeChatCalls++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pollingIntervalMillis: 7000,
          nextPageToken: `token_${youtubeChatCalls}`,
          items: [
            {
              id: `yt_msg_${youtubeChatCalls}`,
              snippet: { publishedAt: new Date(1700000000000 + youtubeChatCalls * 1000).toISOString(), displayMessage: `YT message ${youtubeChatCalls}` },
              authorDetails: { displayName: `YTUser${youtubeChatCalls}` },
            },
          ],
        }),
      }
    }
    return { ok: false, status: 404 }
  }

  const manager = new ConnectorManager({
    chatHub: hub,
    onStatsUpdate: () => {},
    tiktokConnectionFactory: (username) => {
      fakeTikTok = new FakeTikTokConnection(username)
      return fakeTikTok
    },
    youtubeFetchFn: fakeFetch,
    twitchWsFactory: () => {
      fakeTwitch = new FakeTwitchSocket()
      return fakeTwitch
    },
  })

  try {
    manager.applyConfig({
      version: 2,
      tiktok: { enabled: true, username: 'streamer_tt' },
      youtube: {
        enabled: true,
        mode: 'api',
        target: 'vid12345678',
        apiKey: 'yt_key',
        videoId: 'vid12345678',
        channelId: '',
        apiPollIntervalMs: 7000,
        autoFallbackToApi: true,
      },
      twitch: { enabled: true, channel: 'streamer_tw' },
      stats: { pollIntervalMs: 60000 },
      notif: { displayMs: 4000, gapMs: 600, maxQueue: 20 },
      chatFormat: { tiktokTag: '[TT]', youtubeTag: '[YT]', twitchTag: '[TW]', hidePlatformTags: false },
      archive: { enabled: true },
    })

    await new Promise((resolve) => setTimeout(resolve, 60))

    fakeTikTok.emit(WebcastEvent.CHAT, {
      msgId: 'tt_msg_1',
      content: 'Pesan dari TikTok!',
      user: { nickname: 'TikTokFan' },
    })

    fakeTwitch.readyState = 1
    fakeTwitch.emit('open', {})
    fakeTwitch.emit('message', {
      data: '@id=tw_1;display-name=TwitchFan :twitchfan!t@t.tmi.twitch.tv PRIVMSG #streamer_tw :Halo dari Twitch!\r\n',
    })

    await new Promise((resolve) => setTimeout(resolve, 60))

    const feed = hub.since(0)
    const platforms = feed.items.map((it) => it.platform)
    assert.equal(platforms.includes('tiktok'), true)
    assert.equal(platforms.includes('youtube'), true)
    assert.equal(platforms.includes('twitch'), true)

    // Twitch mod delete purges from ChatHub automatically
    fakeTwitch.emit('message', {
      data: '@target-msg-id=tw_1 :tmi.twitch.tv CLEARMSG #streamer_tw :Halo dari Twitch!\r\n',
    })
    assert.equal(hub.since(0).items.some((it) => it.id === 'tw_1'), false)

    // Toggling TikTok via applyConfig must NOT restart already-live YouTube or Twitch
    const prevFakeTwitch = fakeTwitch
    const prevYtChatCalls = youtubeChatCalls
    manager.applyConfig({
      version: 2,
      tiktok: { enabled: false, username: 'streamer_tt' },
      youtube: {
        enabled: true,
        mode: 'api',
        target: 'vid12345678',
        apiKey: 'yt_key',
        videoId: 'vid12345678',
        channelId: '',
        apiPollIntervalMs: 7000,
        autoFallbackToApi: true,
      },
      twitch: { enabled: true, channel: 'streamer_tw' },
      stats: { pollIntervalMs: 60000 },
      notif: { displayMs: 4000, gapMs: 600, maxQueue: 20 },
      chatFormat: { tiktokTag: '[TT]', youtubeTag: '[YT]', twitchTag: '[TW]', hidePlatformTags: false },
      archive: { enabled: true },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(fakeTwitch, prevFakeTwitch, 'Twitch socket must not be recreated when config is unchanged')
    assert.equal(prevFakeTwitch.closed, false)
    assert.equal(youtubeChatCalls, prevYtChatCalls, 'YouTube connector must not re-poll/restart when config is unchanged')

    // Stop TikTok: YouTube & Twitch remain active
    manager.stopPlatform('tiktok')
    assert.equal(fakeTikTok.disconnected, true)
    assert.equal(manager.getPlatformStatus('tiktok').enabled, false)
    assert.equal(manager.getPlatformStatus('youtube').enabled, true)
    assert.equal(manager.getPlatformStatus('twitch').enabled, true)

    // Stop Twitch & YouTube
    manager.stopPlatform('twitch')
    assert.equal(fakeTwitch.closed, true)
    assert.equal(manager.getPlatformStatus('twitch').enabled, false)
    manager.stopPlatform('youtube')
    assert.equal(manager.getPlatformStatus('youtube').enabled, false)
  } finally {
    manager.stopAll()
  }
})
