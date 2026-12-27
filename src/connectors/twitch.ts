import type {
  ChatBadge,
  ChatEventKind,
  ChatHighlight,
  ChatMessageRun,
  ChatModerateDeletePayload,
  PlatformStatus,
} from '../chat-types'
import { logInfo } from '../error-log'

export const TWITCH_IRC_WS_URL = 'wss://irc-ws.chat.twitch.tv:443'

export interface TwitchChatPayload {
  platform: 'twitch'
  id: string
  author: string
  authorId?: string
  authorColor?: string
  message: string
  ts: number
  badges?: ChatBadge[]
  runs?: ChatMessageRun[]
  kind?: ChatEventKind
  highlight?: ChatHighlight
}

export interface TwitchStatsPayload {
  platform?: string
  username?: string
  displayName?: string
  isLive?: boolean
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener?(type: string, listener: (event: any) => void): void
}

export interface TwitchConnectorOptions {
  onChat: (payload: TwitchChatPayload) => void
  onModerateDelete?: (payload: ChatModerateDeletePayload) => void
  onStats?: (stats: TwitchStatsPayload) => Promise<void> | void
  wsFactory?: (url: string) => WebSocketLike
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
}

export interface ParsedTwitchIrcMessage {
  tags: Record<string, string>
  prefix: string | null
  command: string
  params: string[]
  trailing: string | null
}

export type TwitchIrcEvent =
  | { type: 'ping'; token: string }
  | { type: 'pong' }
  | { type: 'reconnect' }
  | { type: 'joined'; channel: string }
  | { type: 'chat'; payload: TwitchChatPayload }
  | { type: 'delete'; payload: ChatModerateDeletePayload }
  | { type: 'ignored' }

const CHANNEL_NAME_RE = /^[a-z0-9_]{2,25}$/
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const HEARTBEAT_IDLE_MS = 240_000
const HEARTBEAT_TIMEOUT_MS = 15_000
const INITIAL_RECONNECT_MS = 2_000
const MAX_RECONNECT_MS = 60_000

export function normalizeTwitchChannel(raw: string): string {
  const input = String(raw || '').trim()
  if (!input) return ''

  let candidate = input
  if (/^https?:\/\//i.test(input) || /^(?:www\.|m\.)?twitch\.tv\//i.test(input)) {
    try {
      const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`)
      const seg = url.pathname.split('/').filter(Boolean)[0]
      candidate = seg || ''
    } catch {
      return ''
    }
  }

  candidate = candidate.replace(/^[@#]+/, '').split(/[/?#\s]/)[0]?.toLowerCase().trim() || ''
  return CHANNEL_NAME_RE.test(candidate) ? candidate : ''
}

export function unescapeIrcTagValue(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch
      continue
    }
    const next = raw[++i]
    if (next === ':') out += ';'
    else if (next === 's') out += ' '
    else if (next === '\\') out += '\\'
    else if (next === 'r') out += '\r'
    else if (next === 'n') out += '\n'
    else out += next
  }
  return out
}

function parseRawIrc(line: string): ParsedTwitchIrcMessage | null {
  let rest = line.replace(/\r?\n$/, '')
  if (!rest) return null

  const tags: Record<string, string> = {}
  if (rest.startsWith('@')) {
    const spaceIdx = rest.indexOf(' ')
    if (spaceIdx === -1) return null
    const rawTags = rest.slice(1, spaceIdx)
    for (const part of rawTags.split(';')) {
      if (!part) continue
      const eq = part.indexOf('=')
      if (eq === -1) tags[part] = ''
      else tags[part.slice(0, eq)] = unescapeIrcTagValue(part.slice(eq + 1))
    }
    rest = rest.slice(spaceIdx + 1)
  }

  let prefix: string | null = null
  if (rest.startsWith(':')) {
    const spaceIdx = rest.indexOf(' ')
    if (spaceIdx === -1) return null
    prefix = rest.slice(1, spaceIdx)
    rest = rest.slice(spaceIdx + 1)
  }

  let trailing: string | null = null
  const trailingIdx = rest.indexOf(' :')
  if (trailingIdx !== -1) {
    trailing = rest.slice(trailingIdx + 2)
    rest = rest.slice(0, trailingIdx)
  }

  const parts = rest.trim().split(/\s+/).filter(Boolean)
  const command = parts.shift()
  if (!command) return null

  return { tags, prefix, command, params: parts, trailing }
}

function parseTwitchBadges(rawBadges: string | undefined): ChatBadge[] {
  if (!rawBadges) return []
  const badges: ChatBadge[] = []
  const seen = new Set<string>()
  const push = (badge: ChatBadge) => {
    const key = `${badge.type}:${badge.label}`
    if (seen.has(key)) return
    seen.add(key)
    badges.push(badge)
  }

  for (const token of rawBadges.split(',')) {
    const slash = token.indexOf('/')
    const name = (slash === -1 ? token : token.slice(0, slash)).trim().toLowerCase()
    const version = slash === -1 ? '' : token.slice(slash + 1).trim()
    if (!name) continue

    if (name === 'broadcaster') push({ type: 'owner', label: 'HOST' })
    else if (name === 'moderator' || name === 'lead_moderator') push({ type: 'mod', label: 'MOD' })
    else if (name === 'vip') push({ type: 'vip', label: 'VIP' })
    else if (name === 'subscriber' || name === 'founder') push({ type: 'sub', label: 'SUB' })
    else if (name === 'bits') push({ type: 'gifter', label: version ? `BITS ${version}` : 'BITS' })
    else if (name === 'sub-gifter') push({ type: 'gifter', label: 'GIFTER' })
    else if (name === 'partner' || name === 'ambassador') push({ type: 'verified', label: '✓' })
  }
  return badges
}

function buildEmoteRuns(message: string, rawEmotes: string | undefined): ChatMessageRun[] | undefined {
  if (!rawEmotes) return undefined
  const codePoints = Array.from(message)
  const spans: Array<{ start: number; end: number; id: string }> = []

  for (const group of rawEmotes.split('/')) {
    const colon = group.indexOf(':')
    if (colon <= 0) continue
    const id = group.slice(0, colon).trim()
    const ranges = group.slice(colon + 1).split(',')
    if (!id) continue
    for (const range of ranges) {
      const dash = range.indexOf('-')
      if (dash <= 0) continue
      const start = Number(range.slice(0, dash))
      const end = Number(range.slice(dash + 1))
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= codePoints.length) {
        continue
      }
      spans.push({ start, end, id })
    }
  }

  if (spans.length === 0) return undefined
  spans.sort((a, b) => a.start - b.start)

  const runs: ChatMessageRun[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    if (span.start > cursor) {
      runs.push({ type: 'text', text: codePoints.slice(cursor, span.start).join('') })
    }
    const name = codePoints.slice(span.start, span.end + 1).join('')
    runs.push({
      type: 'emote',
      id: span.id,
      name,
      url: `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(span.id)}/default/dark/2.0`,
    })
    cursor = span.end + 1
  }
  if (cursor < codePoints.length) {
    runs.push({ type: 'text', text: codePoints.slice(cursor).join('') })
  }
  return runs.length > 0 ? runs : undefined
}

function stripActionWrapper(raw: string): string {
  if (raw.startsWith('\u0001ACTION ') && raw.endsWith('\u0001')) {
    return raw.slice(8, -1)
  }
  return raw.replace(/\u0001/g, '')
}

function extractNickFromPrefix(prefix: string | null): string {
  if (!prefix) return ''
  const bang = prefix.indexOf('!')
  return bang === -1 ? prefix : prefix.slice(0, bang)
}

function parseTimestamp(rawTs: string | undefined, fallback: number): number {
  const n = Number(rawTs)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function mapUserNoticeHighlight(msgId: string, systemMsg: string): { kind: ChatEventKind; highlight: ChatHighlight } | null {
  if (msgId === 'sub' || msgId === 'resub' || msgId === 'primepaidupgrade' || msgId === 'giftpaidupgrade') {
    return {
      kind: 'membership',
      highlight: {
        label: msgId === 'resub' ? 'RESUB' : 'SUB',
        systemMessage: systemMsg || 'Subscribed',
        accentColor: '#9146ff',
      },
    }
  }
  if (msgId === 'subgift' || msgId === 'submysterygift' || msgId === 'anonsubgift') {
    return {
      kind: 'gift',
      highlight: {
        label: 'GIFT SUB',
        systemMessage: systemMsg || 'Gifted a subscription',
        accentColor: '#9146ff',
      },
    }
  }
  if (msgId === 'raid') {
    return {
      kind: 'raid',
      highlight: {
        label: 'RAID',
        systemMessage: systemMsg || 'Incoming raid',
        accentColor: '#f59e0b',
      },
    }
  }
  if (msgId === 'announcement') {
    return {
      kind: 'announcement',
      highlight: {
        label: 'ANNOUNCEMENT',
        ...(systemMsg ? { systemMessage: systemMsg } : {}),
        accentColor: '#3b82f6',
      },
    }
  }
  return null
}

export function parseTwitchIrcLine(line: string, nowMs: number = Date.now()): TwitchIrcEvent {
  const msg = parseRawIrc(line)
  if (!msg) return { type: 'ignored' }

  if (msg.command === 'PING') {
    return { type: 'ping', token: msg.trailing ?? msg.params[0] ?? 'tmi.twitch.tv' }
  }
  if (msg.command === 'PONG') return { type: 'pong' }
  if (msg.command === 'RECONNECT') return { type: 'reconnect' }
  if (msg.command === 'ROOMSTATE' || msg.command === '366') {
    const ch = (msg.command === '366' ? msg.params[1] : msg.params[0]) || ''
    return { type: 'joined', channel: ch.replace(/^#/, '').toLowerCase() }
  }

  if (msg.command === 'PRIVMSG') {
    const rawText = msg.trailing ?? ''
    const cleanMessage = stripActionWrapper(rawText)
    if (!cleanMessage.trim()) return { type: 'ignored' }

    const author = msg.tags['display-name'] || extractNickFromPrefix(msg.prefix) || 'viewer'
    const authorId = msg.tags['user-id'] || undefined
    const rawColor = msg.tags['color'] || ''
    const authorColor = HEX_COLOR_RE.test(rawColor) ? rawColor : undefined
    const badges = parseTwitchBadges(msg.tags['badges'])
    const runs = buildEmoteRuns(cleanMessage, msg.tags['emotes'])
    const bits = Number(msg.tags['bits'])
    const hasBits = Number.isFinite(bits) && bits > 0
    const ts = parseTimestamp(msg.tags['tmi-sent-ts'], nowMs)
    const id = msg.tags['id'] || `${author}:${cleanMessage}:${Math.floor(ts / 10_000)}`

    return {
      type: 'chat',
      payload: {
        platform: 'twitch',
        id,
        author,
        ...(authorId ? { authorId } : {}),
        ...(authorColor ? { authorColor } : {}),
        message: cleanMessage,
        ts,
        ...(badges.length > 0 ? { badges } : {}),
        ...(runs ? { runs } : {}),
        kind: hasBits ? 'bits' : 'chat',
        ...(hasBits ? {
          highlight: {
            label: 'BITS',
            amountText: `${bits} Bits`,
            accentColor: '#a855f7',
          },
        } : {}),
      },
    }
  }

  if (msg.command === 'USERNOTICE') {
    const msgId = (msg.tags['msg-id'] || '').toLowerCase()
    const mapped = mapUserNoticeHighlight(msgId, msg.tags['system-msg'] || '')
    if (!mapped) return { type: 'ignored' }

    const author = msg.tags['display-name'] || msg.tags['login'] || extractNickFromPrefix(msg.prefix) || 'viewer'
    const authorId = msg.tags['user-id'] || undefined
    const rawColor = msg.tags['color'] || ''
    const authorColor = HEX_COLOR_RE.test(rawColor) ? rawColor : undefined
    const badges = parseTwitchBadges(msg.tags['badges'])
    const userText = stripActionWrapper(msg.trailing ?? '').trim()
    const message = userText || mapped.highlight.systemMessage || mapped.highlight.label
    const runs = userText ? buildEmoteRuns(userText, msg.tags['emotes']) : undefined
    const ts = parseTimestamp(msg.tags['tmi-sent-ts'], nowMs)
    const id = msg.tags['id'] || `un:${msgId}:${author}:${ts}`

    return {
      type: 'chat',
      payload: {
        platform: 'twitch',
        id,
        author,
        ...(authorId ? { authorId } : {}),
        ...(authorColor ? { authorColor } : {}),
        message,
        ts,
        ...(badges.length > 0 ? { badges } : {}),
        ...(runs ? { runs } : {}),
        kind: mapped.kind,
        highlight: mapped.highlight,
      },
    }
  }

  if (msg.command === 'CLEARCHAT') {
    const targetUserId = msg.tags['target-user-id'] || undefined
    const targetNick = (msg.trailing ?? '').trim() || undefined
    if (targetUserId || targetNick) {
      return {
        type: 'delete',
        payload: {
          platform: 'twitch',
          ...(targetUserId ? { authorId: targetUserId } : {}),
          ...(targetNick ? { author: targetNick } : {}),
        },
      }
    }
    return { type: 'delete', payload: { platform: 'twitch', clearAll: true } }
  }

  if (msg.command === 'CLEARMSG') {
    const targetMsgId = msg.tags['target-msg-id'] || ''
    if (!targetMsgId) return { type: 'ignored' }
    return { type: 'delete', payload: { platform: 'twitch', id: targetMsgId } }
  }

  return { type: 'ignored' }
}

/**
 * Zero-auth anonymous Twitch IRC WebSocket connector (`justinfan<rand>`).
 * Keeps callback seams clean so a future EventSub WebSocket adapter can sit beside it.
 */
export class TwitchConnector {
  private ws: WebSocketLike | null = null
  private channel = ''
  private generation = 0
  private backoffAttempt = 0
  private reconnectTimer: unknown = null
  private heartbeatTimer: unknown = null
  private pongTimeoutTimer: unknown = null
  private intentionalClose = false
  private readonly wsFactory: (url: string) => WebSocketLike
  private readonly now: () => number
  private readonly schedule: (fn: () => void, ms: number) => unknown
  private readonly cancel: (id: unknown) => void

  private status: PlatformStatus = {
    enabled: false,
    running: false,
    isLive: false,
    lastError: null,
    lastSuccessAt: null,
  }

  constructor(private options: TwitchConnectorOptions) {
    this.wsFactory = options.wsFactory || ((url: string) => new WebSocket(url) as unknown as WebSocketLike)
    this.now = options.now || Date.now
    this.schedule = options.setTimeout || setTimeout
    this.cancel = options.clearTimeout || ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
  }

  getStatus(): PlatformStatus {
    return { ...this.status }
  }

  start(rawChannel: string): void {
    const channel = normalizeTwitchChannel(rawChannel)
    if (!channel) {
      this.status.enabled = true
      this.status.running = false
      this.status.isLive = false
      this.status.lastError = 'Valid Twitch channel username or URL is required'
      this.stopConnectionOnly()
      return
    }

    if (this.ws && this.channel === channel && this.status.running) {
      return
    }

    this.stopConnectionOnly()
    const gen = ++this.generation
    this.channel = channel
    this.intentionalClose = false
    this.status.enabled = true
    this.status.running = true
    this.status.isLive = false
    this.status.lastError = null

    this.openSocket(gen, channel)
  }

  stop(): void {
    this.status.enabled = false
    this.status.running = false
    this.status.isLive = false
    this.status.viewerCount = 0
    this.stopConnectionOnly()
    this.backoffAttempt = 0
    this.channel = ''
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      this.cancel(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.heartbeatTimer !== null) {
      this.cancel(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimeoutTimer !== null) {
      this.cancel(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
  }

  private stopConnectionOnly(): void {
    this.generation++
    this.clearTimers()
    if (this.ws) {
      this.intentionalClose = true
      try { this.ws.close() } catch {}
      this.ws = null
    }
  }

  private resetHeartbeat(gen: number, ws: WebSocketLike): void {
    if (this.heartbeatTimer !== null) {
      this.cancel(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimeoutTimer !== null) {
      this.cancel(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
    this.heartbeatTimer = this.schedule(() => {
      if (gen !== this.generation || this.ws !== ws) return
      try {
        ws.send('PING :liveoverlay')
      } catch {
        return
      }
      this.pongTimeoutTimer = this.schedule(() => {
        if (gen !== this.generation || this.ws !== ws) return
        logInfo('twitch.connector', 'HEARTBEAT_TIMEOUT', { channel: this.channel })
        try { ws.close() } catch {}
      }, HEARTBEAT_TIMEOUT_MS)
    }, HEARTBEAT_IDLE_MS)
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.generation || !this.status.enabled || !this.channel) return
    this.clearTimers()
    this.backoffAttempt++
    const delayMs = Math.min(MAX_RECONNECT_MS, INITIAL_RECONNECT_MS * Math.pow(2, this.backoffAttempt - 1))
    logInfo('twitch.connector', 'SCHEDULE_RECONNECT', { channel: this.channel, delayMs, attempt: this.backoffAttempt })
    this.reconnectTimer = this.schedule(() => {
      this.reconnectTimer = null
      if (gen !== this.generation || !this.status.enabled || !this.channel) return
      this.intentionalClose = false
      this.openSocket(gen, this.channel)
    }, delayMs)
  }

  private openSocket(gen: number, channel: string): void {
    let ws: WebSocketLike
    try {
      ws = this.wsFactory(TWITCH_IRC_WS_URL)
    } catch (err) {
      this.status.running = false
      this.status.isLive = false
      this.status.lastError = err instanceof Error ? err.message : String(err)
      this.scheduleReconnect(gen)
      return
    }

    this.ws = ws
    const anonNick = `justinfan${10_000 + Math.floor(Math.random() * 89_999)}`

    ws.addEventListener('open', () => {
      if (gen !== this.generation || this.ws !== ws) return
      try {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands')
        ws.send('PASS SCHMOOPIIE')
        ws.send(`NICK ${anonNick}`)
        ws.send(`JOIN #${channel}`)
      } catch (err) {
        this.status.lastError = err instanceof Error ? err.message : String(err)
        try { ws.close() } catch {}
        return
      }
      this.backoffAttempt = 0
      this.status.running = true
      this.status.lastError = null
      this.status.lastSuccessAt = new Date(this.now()).toISOString()
      this.resetHeartbeat(gen, ws)
      logInfo('twitch.connector', 'CONNECTED', { channel })
    })

    ws.addEventListener('message', (event: any) => {
      if (gen !== this.generation || this.ws !== ws) return
      this.resetHeartbeat(gen, ws)
      const chunk = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const parsed = parseTwitchIrcLine(line, this.now())
        if (parsed.type === 'ping') {
          try { ws.send(`PONG :${parsed.token}`) } catch {}
        } else if (parsed.type === 'joined') {
          this.status.running = true
          this.status.isLive = true
          this.status.lastSuccessAt = new Date(this.now()).toISOString()
          this.status.lastError = null
          Promise.resolve(
            this.options.onStats?.({
              platform: 'Twitch',
              username: parsed.channel || channel,
              displayName: parsed.channel || channel,
              isLive: true,
            }),
          ).catch(() => {})
        } else if (parsed.type === 'chat') {
          this.status.lastSuccessAt = new Date(this.now()).toISOString()
          this.status.lastError = null
          this.options.onChat(parsed.payload)
        } else if (parsed.type === 'delete') {
          this.options.onModerateDelete?.(parsed.payload)
        } else if (parsed.type === 'reconnect') {
          logInfo('twitch.connector', 'SERVER_RECONNECT', { channel })
          try { ws.close() } catch {}
        }
      }
    })

    ws.addEventListener('error', (event: any) => {
      if (gen !== this.generation || this.ws !== ws) return
      const errMsg = typeof event?.message === 'string' && event.message
        ? event.message
        : 'Twitch IRC WebSocket error'
      this.status.lastError = errMsg
    })

    ws.addEventListener('close', () => {
      if (gen !== this.generation || this.ws !== ws) return
      this.ws = null
      this.status.running = false
      this.status.isLive = false
      Promise.resolve(this.options.onStats?.({ isLive: false })).catch(() => {})
      if (!this.intentionalClose && this.status.enabled) {
        logInfo('twitch.connector', 'DISCONNECTED', { channel })
        this.scheduleReconnect(gen)
      }
    })
  }
}
