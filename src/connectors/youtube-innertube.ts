import type {
  ChatBadge,
  ChatEventKind,
  ChatHighlight,
  ChatMessageRun,
  ChatModerateDeletePayload,
} from '../chat-types'
import { fetchAnonymous } from './youtube-target'

export interface ParsedInnerTubeChat {
  platform: 'youtube'
  id: string
  author: string
  authorId?: string
  message: string
  ts: number
  avatar?: string
  badges?: ChatBadge[]
  runs?: ChatMessageRun[]
  kind?: ChatEventKind
  highlight?: ChatHighlight
}

export type InnerTubeContinuationType = 'invalidation' | 'timed' | 'reload' | null

export interface ParsedInnerTubeBatch {
  chats: ParsedInnerTubeChat[]
  deletes: ChatModerateDeletePayload[]
  nextContinuation: string | null
  continuationType: InnerTubeContinuationType
  allChatContinuation: string | null
  timeoutMs: number | null
  ended: boolean
}

export function argbIntToHex(value: unknown): string | undefined {
  const num = Number(value)
  if (!Number.isFinite(num)) return undefined
  // YouTube encodes colors as 32-bit unsigned ARGB integers (e.g. 0xffe62117)
  const rgb = (num >>> 0) & 0xffffff
  return `#${rgb.toString(16).padStart(6, '0')}`
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function extractSimpleOrRunsText(obj: any): string {
  if (!obj) return ''
  if (typeof obj.simpleText === 'string') return obj.simpleText
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r: any) => {
      if (typeof r?.text === 'string') return r.text
      const shortcuts = r?.emoji?.shortcuts
      if (Array.isArray(shortcuts) && typeof shortcuts[0] === 'string') return shortcuts[0]
      return ''
    }).join('')
  }
  return ''
}

function pickThumbnailUrl(thumbObj: any): string | undefined {
  const list = thumbObj?.thumbnails
  if (!Array.isArray(list) || list.length === 0) return undefined
  const last = list[list.length - 1]
  const url = typeof last?.url === 'string' ? last.url.trim() : ''
  if (!url) return undefined
  return url.startsWith('//') ? `https:${url}` : url
}

function parseRuns(rawRuns: unknown): { message: string; runs: ChatMessageRun[]; hasEmote: boolean } {
  if (!Array.isArray(rawRuns)) return { message: '', runs: [], hasEmote: false }
  const runs: ChatMessageRun[] = []
  let message = ''
  let hasEmote = false

  for (const r of rawRuns) {
    if (typeof r?.text === 'string') {
      message += r.text
      if (r.text) runs.push({ type: 'text', text: r.text })
      continue
    }
    const emoji = r?.emoji
    if (emoji) {
      const name = (Array.isArray(emoji.shortcuts) && typeof emoji.shortcuts[0] === 'string' && emoji.shortcuts[0])
        || normalizeText(emoji.image?.accessibility?.accessibilityData?.label)
        || normalizeText(emoji.emojiId)
        || ':emoji:'
      const url = pickThumbnailUrl(emoji.image)
      const isCustom = emoji.isCustomEmoji === true
      message += name
      if (url && (isCustom || !emoji.emojiId || emoji.emojiId.startsWith('UC') || emoji.emojiId.length > 4)) {
        hasEmote = true
        runs.push({ type: 'emote', id: typeof emoji.emojiId === 'string' ? emoji.emojiId : undefined, name, url })
      } else if (typeof emoji.emojiId === 'string' && emoji.emojiId.trim().length > 0 && !isCustom) {
        // Replace shortcut text with the actual Unicode emoji when available
        message = message.slice(0, -name.length) + emoji.emojiId
        runs.push({ type: 'text', text: emoji.emojiId })
      } else if (url) {
        hasEmote = true
        runs.push({ type: 'emote', name, url })
      } else {
        runs.push({ type: 'text', text: name })
      }
    }
  }

  return { message, runs, hasEmote }
}

function extractBadges(rawBadges: unknown): ChatBadge[] {
  if (!Array.isArray(rawBadges)) return []
  const badges: ChatBadge[] = []
  for (const entry of rawBadges) {
    const renderer = entry?.liveChatAuthorBadgeRenderer
    if (!renderer) continue
    const tooltip = normalizeText(renderer.tooltip)
    const iconType = normalizeText(renderer.icon?.iconType).toUpperCase()
    const customIconUrl = pickThumbnailUrl(renderer.customThumbnail)

    if (iconType === 'OWNER' || /^owner$/i.test(tooltip)) {
      badges.push({ type: 'owner', label: 'HOST' })
    } else if (iconType === 'MODERATOR' || /moderator/i.test(tooltip)) {
      badges.push({ type: 'mod', label: 'MOD' })
    } else if (iconType === 'VERIFIED' || /verified/i.test(tooltip)) {
      badges.push({ type: 'verified', label: '✓' })
    } else if (customIconUrl || /member/i.test(tooltip)) {
      badges.push({ type: 'sub', label: 'MEMBER', ...(customIconUrl ? { iconUrl: customIconUrl } : {}) })
    }
  }
  return badges
}

function parseTimestampMs(rawUsec: unknown, nowMs: number): number {
  const num = Number(rawUsec)
  if (!Number.isFinite(num) || num <= 0) return nowMs
  return Math.floor(num / 1000)
}

function parseChatItem(item: any, nowMs: number): ParsedInnerTubeChat | null {
  if (!item || typeof item !== 'object') return null

  const textRenderer = item.liveChatTextMessageRenderer
  if (textRenderer?.id) {
    const author = extractSimpleOrRunsText(textRenderer.authorName) || 'viewer'
    const authorId = normalizeText(textRenderer.authorExternalChannelId) || undefined
    const avatar = pickThumbnailUrl(textRenderer.authorPhoto)
    const badges = extractBadges(textRenderer.authorBadges)
    const parsed = parseRuns(textRenderer.message?.runs)
    const message = parsed.message || extractSimpleOrRunsText(textRenderer.message)
    if (!message.trim()) return null
    return {
      platform: 'youtube',
      id: String(textRenderer.id),
      author,
      ...(authorId ? { authorId } : {}),
      message,
      ts: parseTimestampMs(textRenderer.timestampUsec, nowMs),
      ...(avatar ? { avatar } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      ...(parsed.hasEmote ? { runs: parsed.runs } : {}),
      kind: 'chat',
    }
  }

  const paidRenderer = item.liveChatPaidMessageRenderer
  if (paidRenderer?.id) {
    const author = extractSimpleOrRunsText(paidRenderer.authorName) || 'viewer'
    const authorId = normalizeText(paidRenderer.authorExternalChannelId) || undefined
    const avatar = pickThumbnailUrl(paidRenderer.authorPhoto)
    const badges = extractBadges(paidRenderer.authorBadges)
    const amountText = extractSimpleOrRunsText(paidRenderer.purchaseAmountText)
    const accentColor = argbIntToHex(paidRenderer.headerBackgroundColor ?? paidRenderer.bodyBackgroundColor)
    const parsed = parseRuns(paidRenderer.message?.runs)
    const message = (parsed.message || extractSimpleOrRunsText(paidRenderer.message)).trim() || amountText || 'Super Chat'
    return {
      platform: 'youtube',
      id: String(paidRenderer.id),
      author,
      ...(authorId ? { authorId } : {}),
      message,
      ts: parseTimestampMs(paidRenderer.timestampUsec, nowMs),
      ...(avatar ? { avatar } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      ...(parsed.hasEmote ? { runs: parsed.runs } : {}),
      kind: 'superchat',
      highlight: {
        label: 'SUPER CHAT',
        ...(amountText ? { amountText } : {}),
        ...(accentColor ? { accentColor } : {}),
      },
    }
  }

  const stickerRenderer = item.liveChatPaidStickerRenderer
  if (stickerRenderer?.id) {
    const author = extractSimpleOrRunsText(stickerRenderer.authorName) || 'viewer'
    const authorId = normalizeText(stickerRenderer.authorExternalChannelId) || undefined
    const avatar = pickThumbnailUrl(stickerRenderer.authorPhoto)
    const badges = extractBadges(stickerRenderer.authorBadges)
    const amountText = extractSimpleOrRunsText(stickerRenderer.purchaseAmountText)
    const accentColor = argbIntToHex(stickerRenderer.moneyChipBackgroundColor ?? stickerRenderer.backgroundColor)
    const stickerUrl = pickThumbnailUrl(stickerRenderer.sticker)
    const stickerLabel = normalizeText(stickerRenderer.sticker?.accessibility?.accessibilityData?.label) || amountText || 'Super Sticker'
    const runs: ChatMessageRun[] | undefined = stickerUrl
      ? [{ type: 'emote', name: stickerLabel, url: stickerUrl, isSticker: true }]
      : undefined
    return {
      platform: 'youtube',
      id: String(stickerRenderer.id),
      author,
      ...(authorId ? { authorId } : {}),
      message: stickerLabel,
      ts: parseTimestampMs(stickerRenderer.timestampUsec, nowMs),
      ...(avatar ? { avatar } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      ...(runs ? { runs } : {}),
      kind: 'sticker',
      highlight: {
        label: 'SUPER STICKER',
        ...(amountText ? { amountText } : {}),
        ...(accentColor ? { accentColor } : {}),
      },
    }
  }

  const memberRenderer = item.liveChatMembershipItemRenderer
  if (memberRenderer?.id) {
    const author = extractSimpleOrRunsText(memberRenderer.authorName) || 'viewer'
    const authorId = normalizeText(memberRenderer.authorExternalChannelId) || undefined
    const avatar = pickThumbnailUrl(memberRenderer.authorPhoto)
    const badges = extractBadges(memberRenderer.authorBadges)
    const primaryText = extractSimpleOrRunsText(memberRenderer.headerPrimaryText)
    const subText = extractSimpleOrRunsText(memberRenderer.headerSubtext)
    const systemMessage = [primaryText, subText].filter(Boolean).join(' ') || 'New member'
    const parsed = parseRuns(memberRenderer.message?.runs)
    const userMessage = (parsed.message || extractSimpleOrRunsText(memberRenderer.message)).trim()
    return {
      platform: 'youtube',
      id: String(memberRenderer.id),
      author,
      ...(authorId ? { authorId } : {}),
      message: userMessage || systemMessage,
      ts: parseTimestampMs(memberRenderer.timestampUsec, nowMs),
      ...(avatar ? { avatar } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      ...(parsed.hasEmote ? { runs: parsed.runs } : {}),
      kind: 'membership',
      highlight: {
        label: 'MEMBER',
        systemMessage,
        accentColor: '#10b981',
      },
    }
  }

  const giftRenderer = item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer
  if (giftRenderer?.id) {
    const header = giftRenderer.header?.liveChatSponsorshipsHeaderRenderer
    const author = extractSimpleOrRunsText(header?.authorName) || 'viewer'
    const authorId = normalizeText(giftRenderer.authorExternalChannelId) || undefined
    const avatar = pickThumbnailUrl(header?.authorPhoto)
    const badges = extractBadges(header?.authorBadges)
    const systemMessage = extractSimpleOrRunsText(header?.primaryText) || 'Gifted memberships'
    return {
      platform: 'youtube',
      id: String(giftRenderer.id),
      author,
      ...(authorId ? { authorId } : {}),
      message: systemMessage,
      ts: parseTimestampMs(giftRenderer.timestampUsec, nowMs),
      ...(avatar ? { avatar } : {}),
      ...(badges.length > 0 ? { badges } : {}),
      kind: 'gift',
      highlight: {
        label: 'GIFT MEMBER',
        systemMessage,
        accentColor: '#10b981',
      },
    }
  }

  return null
}

function extractNextContinuation(liveChatContinuation: any): {
  nextContinuation: string | null
  continuationType: InnerTubeContinuationType
  timeoutMs: number | null
  ended: boolean
} {
  const continuations = liveChatContinuation?.continuations
  if (!Array.isArray(continuations) || continuations.length === 0) {
    return { nextContinuation: null, continuationType: null, timeoutMs: null, ended: true }
  }
  const first = continuations[0]
  let continuationType: InnerTubeContinuationType = null
  let data: any = null
  if (first?.timedContinuationData) {
    continuationType = 'timed'
    data = first.timedContinuationData
  } else if (first?.invalidationContinuationData) {
    continuationType = 'invalidation'
    data = first.invalidationContinuationData
  } else if (first?.reloadContinuationData) {
    continuationType = 'reload'
    data = first.reloadContinuationData
  }
  if (!data || typeof data.continuation !== 'string' || !data.continuation) {
    return { nextContinuation: null, continuationType: null, timeoutMs: null, ended: true }
  }
  const rawTimeout = Number(data.timeoutMs)
  return {
    nextContinuation: data.continuation,
    continuationType,
    timeoutMs: Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : null,
    ended: false,
  }
}

function extractAllChatContinuation(liveChatContinuation: any): string | null {
  const subMenuItems = liveChatContinuation?.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems
  if (!Array.isArray(subMenuItems) || subMenuItems.length < 2) return null

  const liveChatItem = subMenuItems.find((item: any) => /live chat/i.test(String(item?.title || '')))
    || subMenuItems[1]
  if (!liveChatItem || liveChatItem.selected === true) return null

  const token = liveChatItem?.continuation?.reloadContinuationData?.continuation
    || liveChatItem?.continuation?.timedContinuationData?.continuation
    || liveChatItem?.continuation?.invalidationContinuationData?.continuation
  return typeof token === 'string' && token.length > 60 ? token : null
}

export function parseInnerTubeActions(data: any, nowMs: number = Date.now()): ParsedInnerTubeBatch {
  const lcc = data?.continuationContents?.liveChatContinuation
  if (!lcc) {
    return { chats: [], deletes: [], nextContinuation: null, continuationType: null, allChatContinuation: null, timeoutMs: null, ended: true }
  }

  const chats: ParsedInnerTubeChat[] = []
  const deletes: ChatModerateDeletePayload[] = []
  const actions = Array.isArray(lcc.actions) ? lcc.actions : []

  for (const action of actions) {
    if (action?.addChatItemAction?.item) {
      const chat = parseChatItem(action.addChatItemAction.item, nowMs)
      if (chat) chats.push(chat)
    } else if (action?.removeChatItemAction?.targetItemId) {
      deletes.push({
        platform: 'youtube',
        id: String(action.removeChatItemAction.targetItemId),
      })
    } else if (action?.removeChatItemByAuthorAction?.externalChannelId) {
      deletes.push({
        platform: 'youtube',
        authorId: String(action.removeChatItemByAuthorAction.externalChannelId),
      })
    }
  }

  const cont = extractNextContinuation(lcc)
  return {
    chats,
    deletes,
    nextContinuation: cont.nextContinuation,
    continuationType: cont.continuationType,
    allChatContinuation: extractAllChatContinuation(lcc),
    timeoutMs: cont.timeoutMs,
    ended: cont.ended,
  }
}

export async function fetchInnerTubeLiveChat(
  params: {
    apiKey: string
    clientVersion: string
    continuation: string
    fetchFn: typeof fetch
  },
): Promise<any> {
  const url = `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${encodeURIComponent(params.apiKey)}&prettyPrint=false`
  const body = JSON.stringify({
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: params.clientVersion,
        hl: 'en',
        gl: 'ID',
      },
    },
    continuation: params.continuation,
  })
  const res = await fetchAnonymous(params.fetchFn, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`YouTube InnerTube HTTP ${res.status}: ${errText.slice(0, 200)}`)
  }
  return await res.json()
}
