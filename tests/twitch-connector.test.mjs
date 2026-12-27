import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TwitchConnector,
  normalizeTwitchChannel,
  parseTwitchIrcLine,
} from '../src/connectors/twitch.ts'

class FakeWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.closed = false
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(listener)
  }

  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn(event)
  }

  send(data) {
    this.sent.push(data)
  }

  close() {
    this.closed = true
    this.readyState = 3
    this.emit('close', {})
  }

  open() {
    this.readyState = 1
    this.emit('open', {})
  }
}

test('normalizeTwitchChannel handles usernames, @/# prefixes, and twitch.tv URLs', () => {
  assert.equal(normalizeTwitchChannel('F1Studio'), 'f1studio')
  assert.equal(normalizeTwitchChannel('@F1_Studio'), 'f1_studio')
  assert.equal(normalizeTwitchChannel('#mychannel'), 'mychannel')
  assert.equal(normalizeTwitchChannel('https://www.twitch.tv/MyStream?lang=en'), 'mystream')
  assert.equal(normalizeTwitchChannel('m.twitch.tv/racing_id/about'), 'racing_id')
  assert.equal(normalizeTwitchChannel('x'), '')
  assert.equal(normalizeTwitchChannel('   '), '')
})

test('parseTwitchIrcLine parses PRIVMSG tags, Unicode emotes, /me action, bits, USERNOTICE, and deletes', () => {
  // "🔥 Kappa hi" => code points: 🔥(0), ' '(1), K(2)..a(6), ' '(7), h(8), i(9)
  const privmsg = '@badge-info=;badges=broadcaster/1,moderator/1,vip/1,subscriber/12;bits=100;color=#9146FF;display-name=Setyo;emotes=25:2-6;id=msg-123;tmi-sent-ts=1700000000000;user-id=42 :setyo!setyo@setyo.tmi.twitch.tv PRIVMSG #f1studio :🔥 Kappa hi'
  const parsed = parseTwitchIrcLine(privmsg, 1000)
  assert.equal(parsed.type, 'chat')
  assert.equal(parsed.payload.platform, 'twitch')
  assert.equal(parsed.payload.id, 'msg-123')
  assert.equal(parsed.payload.author, 'Setyo')
  assert.equal(parsed.payload.authorId, '42')
  assert.equal(parsed.payload.authorColor, '#9146FF')
  assert.equal(parsed.payload.kind, 'bits')
  assert.equal(parsed.payload.highlight?.amountText, '100 Bits')
  assert.deepEqual(parsed.payload.badges, [
    { type: 'owner', label: 'HOST' },
    { type: 'mod', label: 'MOD' },
    { type: 'vip', label: 'VIP' },
    { type: 'sub', label: 'SUB' },
  ])
  assert.deepEqual(parsed.payload.runs, [
    { type: 'text', text: '🔥 ' },
    {
      type: 'emote',
      id: '25',
      name: 'Kappa',
      url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
    },
    { type: 'text', text: ' hi' },
  ])

  const actionLine = '@display-name=Racer;id=act-1 :racer!racer@racer.tmi.twitch.tv PRIVMSG #f1studio :\u0001ACTION waves hello\u0001'
  const act = parseTwitchIrcLine(actionLine, 1000)
  assert.equal(act.type, 'chat')
  assert.equal(act.payload.message, 'waves hello')

  const subNotice = '@display-name=NewSub;id=sub-1;msg-id=resub;system-msg=NewSub\\ssubscribed\\sfor\\s6\\smonths!;tmi-sent-ts=1700000005000 :tmi.twitch.tv USERNOTICE #f1studio :Semangat live!'
  const notice = parseTwitchIrcLine(subNotice, 1000)
  assert.equal(notice.type, 'chat')
  assert.equal(notice.payload.kind, 'membership')
  assert.equal(notice.payload.highlight?.label, 'RESUB')
  assert.equal(notice.payload.highlight?.systemMessage, 'NewSub subscribed for 6 months!')
  assert.equal(notice.payload.message, 'Semangat live!')

  const clearMsg = '@target-msg-id=msg-123 :tmi.twitch.tv CLEARMSG #f1studio :bad text'
  assert.deepEqual(parseTwitchIrcLine(clearMsg), {
    type: 'delete',
    payload: { platform: 'twitch', id: 'msg-123' },
  })

  const clearUser = '@target-user-id=99 :tmi.twitch.tv CLEARCHAT #f1studio :spammer'
  assert.deepEqual(parseTwitchIrcLine(clearUser), {
    type: 'delete',
    payload: { platform: 'twitch', authorId: '99', author: 'spammer' },
  })

  const clearAll = ':tmi.twitch.tv CLEARCHAT #f1studio'
  assert.deepEqual(parseTwitchIrcLine(clearAll), {
    type: 'delete',
    payload: { platform: 'twitch', clearAll: true },
  })
})

test('TwitchConnector performs anonymous justinfan handshake, replies PONG, emits deletes, and reconnects', () => {
  const sockets = []
  const chats = []
  const deletes = []
  const timers = []

  const connector = new TwitchConnector({
    onChat: (p) => chats.push(p),
    onModerateDelete: (d) => deletes.push(d),
    wsFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, canceled: false }
      timers.push(t)
      return t
    },
    clearTimeout: (t) => {
      if (t) t.canceled = true
    },
  })

  try {
    connector.start('https://twitch.tv/F1StudioID')
    assert.equal(sockets.length, 1)
    assert.equal(sockets[0].url, 'wss://irc-ws.chat.twitch.tv:443')

    sockets[0].open()
    assert.equal(sockets[0].sent[0], 'CAP REQ :twitch.tv/tags twitch.tv/commands')
    assert.equal(sockets[0].sent[1], 'PASS SCHMOOPIIE')
    assert.match(sockets[0].sent[2], /^NICK justinfan\d+$/)
    assert.equal(sockets[0].sent[3], 'JOIN #f1studioid')

    sockets[0].emit('message', {
      data: ':tmi.twitch.tv ROOMSTATE #f1studioid\r\nPING :tmi.twitch.tv\r\n@id=c1;display-name=Viewer :viewer!v@v.tmi.twitch.tv PRIVMSG #f1studioid :Halo Twitch!\r\n@target-msg-id=c1 :tmi.twitch.tv CLEARMSG #f1studioid :Halo Twitch!\r\n',
    })

    assert.equal(connector.getStatus().isLive, true)
    assert.ok(sockets[0].sent.includes('PONG :tmi.twitch.tv'))
    assert.equal(chats.length, 1)
    assert.equal(chats[0].message, 'Halo Twitch!')
    assert.deepEqual(deletes, [{ platform: 'twitch', id: 'c1' }])

    // Unexpected disconnect triggers backoff reconnect
    sockets[0].emit('close', {})
    assert.equal(connector.getStatus().isLive, false)
    const reconnectTimer = timers.find((t) => !t.canceled && t.ms === 2000)
    assert.ok(reconnectTimer)
    reconnectTimer.fn()
    assert.equal(sockets.length, 2)
  } finally {
    connector.stop()
  }
})
