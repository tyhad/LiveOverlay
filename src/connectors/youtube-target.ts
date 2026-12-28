export type YouTubeTarget =
  | { kind: 'video'; videoId: string }
  | { kind: 'handle'; handle: string }
  | { kind: 'channel'; channelId: string }

export interface YouTubeLivePageInfo {
  apiKey: string | null
  clientVersion: string
  videoId: string | null
  isLive: boolean
  isUpcoming: boolean
  channelId: string | null
  channelTitle: string | null
  title: string | null
  viewerCount: number | null
  likeCount: number | null
  initialContinuation: string | null
  liveChatDisabled: boolean
}

const DEFAULT_INNERTUBE_CLIENT_VERSION = '2.20260101.01.00'
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/
const CHANNEL_ID_RE = /^UC[a-zA-Z0-9_-]{22}$/
const ANONYMOUS_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * Normalize flexible user input (@handle, channelId, videoId, or YouTube URL)
 * into a structured YouTubeTarget.
 */
export function parseYouTubeTarget(raw: string): YouTubeTarget | null {
  const input = String(raw || '').trim()
  if (!input) return null

  // Direct IDs / handles
  if (VIDEO_ID_RE.test(input)) {
    return { kind: 'video', videoId: input }
  }
  if (CHANNEL_ID_RE.test(input)) {
    return { kind: 'channel', channelId: input }
  }
  if (input.startsWith('@')) {
    const cleaned = input.replace(/^@+/, '').split(/[/?#\s]/)[0]?.trim()
    return cleaned ? { kind: 'handle', handle: `@${cleaned}` } : null
  }

  // URL forms
  const hasScheme = /^https?:\/\//i.test(input)
  const looksLikeUrl = hasScheme || /^(?:www\.|m\.|music\.|studio\.)?(?:youtube\.com|youtu\.be)\//i.test(input)
  if (looksLikeUrl) {
    let url: URL
    try {
      url = new URL(hasScheme ? input : `https://${input}`)
    } catch {
      return null
    }

    const host = url.hostname.toLowerCase().replace(/^(?:www\.|m\.|music\.)/, '')
    const segments = url.pathname.split('/').filter(Boolean)

    if (host === 'youtu.be') {
      const id = segments[0]
      return id && VIDEO_ID_RE.test(id) ? { kind: 'video', videoId: id } : null
    }

    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const vParam = url.searchParams.get('v')
      if (vParam && VIDEO_ID_RE.test(vParam)) {
        return { kind: 'video', videoId: vParam }
      }
      if ((segments[0] === 'live' || segments[0] === 'shorts' || segments[0] === 'embed') && segments[1] && VIDEO_ID_RE.test(segments[1])) {
        return { kind: 'video', videoId: segments[1] }
      }
      if (segments[0] === 'channel' && segments[1] && CHANNEL_ID_RE.test(segments[1])) {
        return { kind: 'channel', channelId: segments[1] }
      }
      if (segments[0] && segments[0].startsWith('@')) {
        const cleaned = segments[0].replace(/^@+/, '').trim()
        return cleaned ? { kind: 'handle', handle: `@${cleaned}` } : null
      }
      // Legacy custom URL e.g. youtube.com/c/Name or youtube.com/user/Name -> try as @handle
      if ((segments[0] === 'c' || segments[0] === 'user') && segments[1]) {
        const cleaned = segments[1].replace(/^@+/, '').trim()
        return cleaned ? { kind: 'handle', handle: `@${cleaned}` } : null
      }
    }

    if (host === 'studio.youtube.com') {
      if (segments[0] === 'video' && segments[1] && VIDEO_ID_RE.test(segments[1])) {
        return { kind: 'video', videoId: segments[1] }
      }
      if (segments[0] === 'channel' && segments[1] && CHANNEL_ID_RE.test(segments[1])) {
        return { kind: 'channel', channelId: segments[1] }
      }
    }
    return null
  }

  // Plain text fallback -> treat as @handle
  const cleanedHandle = input.replace(/^@+/, '').replace(/\s+/g, '')
  if (!cleanedHandle) return null
  return { kind: 'handle', handle: `@${cleanedHandle}` }
}

export function targetToLivePageUrl(target: YouTubeTarget): string {
  if (target.kind === 'video') {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(target.videoId)}`
  }
  if (target.kind === 'channel') {
    return `https://www.youtube.com/channel/${encodeURIComponent(target.channelId)}/live`
  }
  return `https://www.youtube.com/@${encodeURIComponent(target.handle.replace(/^@+/, ''))}/live`
}

/**
 * Extract a JSON object following one of the provided markers using a balanced-brace
 * scanner that respects string literals and escape sequences.
 */
export function extractJsonAfterMarker(source: string, markers: string[]): unknown | null {
  for (const marker of markers) {
    let idx = source.indexOf(marker)
    while (idx !== -1) {
      const start = source.indexOf('{', idx + marker.length)
      if (start !== -1 && start - (idx + marker.length) < 64) {
        const jsonStr = sliceBalancedObject(source, start)
        if (jsonStr) {
          try {
            return JSON.parse(jsonStr)
          } catch {
            // Try next occurrence
          }
        }
      }
      idx = source.indexOf(marker, idx + marker.length)
    }
  }
  return null
}

function sliceBalancedObject(source: string, start: number): string | null {
  if (source[start] !== '{') return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        return source.slice(start, i + 1)
      }
    }
  }
  return null
}

function parseCompactCount(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const directDigits = text.replace(/[^\d]/g, '')
  if (!directDigits) return null
  const num = Number(directDigits)
  return Number.isFinite(num) ? num : null
}

function pickContinuationFromLiveChatRenderer(renderer: any): string | null {
  if (!renderer || typeof renderer !== 'object') return null

  // Primary: renderer.continuations[0] holds the real video-bound token on /watch & /live HTML.
  // viewSelector.subMenuItems on /watch often holds 44-char stub tokens that return HTTP 400.
  const continuations = renderer?.continuations
  if (Array.isArray(continuations) && continuations.length > 0) {
    const c = continuations[0]
    const token = c?.reloadContinuationData?.continuation
      || c?.timedContinuationData?.continuation
      || c?.invalidationContinuationData?.continuation
    if (typeof token === 'string' && token) return token
  }

  // Fallback only when continuations is absent: accept only full-length (>60 char) tokens.
  const subMenuItems = renderer?.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems
  if (Array.isArray(subMenuItems) && subMenuItems.length > 0) {
    const liveChatItem = subMenuItems.find((item: any) => /live chat/i.test(String(item?.title || '')))
      || (subMenuItems.length > 1 ? subMenuItems[1] : subMenuItems[0])
    const contToken = liveChatItem?.continuation?.reloadContinuationData?.continuation
      || liveChatItem?.continuation?.timedContinuationData?.continuation
      || liveChatItem?.continuation?.invalidationContinuationData?.continuation
    if (typeof contToken === 'string' && contToken.length > 60) return contToken
  }
  return null
}

function extractViewerCountFromData(initialData: any): number | null {
  const videoPrimary = initialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents
  if (!Array.isArray(videoPrimary)) return null
  for (const entry of videoPrimary) {
    const vc = entry?.videoPrimaryInfoRenderer?.viewCount?.videoViewCountRenderer
    if (!vc) continue
    const runs = vc?.viewCount?.runs
    if (Array.isArray(runs)) {
      const joined = runs.map((r: any) => r?.text || '').join('')
      const parsed = parseCompactCount(joined)
      if (parsed !== null) return parsed
    }
    const simple = vc?.viewCount?.simpleText ?? vc?.shortViewCount?.simpleText
    const parsed = parseCompactCount(simple)
    if (parsed !== null) return parsed
  }
  return null
}

function extractLikeCountFromData(initialData: any): number | null {
  const contents = initialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents
  if (!Array.isArray(contents)) return null
  for (const entry of contents) {
    const topLevel = entry?.videoPrimaryInfoRenderer?.videoActions?.menuRenderer?.topLevelButtons
    if (!Array.isArray(topLevel)) continue
    for (const btn of topLevel) {
      const vm = btn?.segmentedLikeDislikeButtonViewModel?.likeButtonViewModel?.likeButtonViewModel
      const toggle = vm?.toggleButtonViewModel?.toggleButtonViewModel?.defaultButtonViewModel?.buttonViewModel
      const aria = String(toggle?.accessibilityText || '')
      const fromAria = aria.match(/([\d.,]+)\s+(?:other\s+)?people/i)
      if (fromAria?.[1]) {
        const parsed = parseCompactCount(fromAria[1])
        if (parsed !== null) return parsed
      }
      const legacy = btn?.segmentedLikeDislikeButtonRenderer?.likeButton?.toggleButtonRenderer
      const label = String(legacy?.defaultText?.accessibility?.accessibilityData?.label || '')
      const parsedLegacy = parseCompactCount(label)
      if (parsedLegacy !== null) return parsedLegacy
    }
  }
  return null
}

function extractTextRunOrSimple(obj: any): string | null {
  if (typeof obj === 'string') {
    const trimmed = obj.trim()
    return trimmed || null
  }
  if (!obj || typeof obj !== 'object') return null
  if (typeof obj.simpleText === 'string') {
    const trimmed = obj.simpleText.trim()
    return trimmed || null
  }
  if (Array.isArray(obj.runs)) {
    const joined = obj.runs.map((r: any) => (typeof r?.text === 'string' ? r.text : '')).join('').trim()
    return joined || null
  }
  return null
}

function extractWatchMetadataFromData(initialData: any): {
  isLiveFromViewCount: boolean
  title: string | null
  channelTitle: string | null
  channelId: string | null
} {
  let isLiveFromViewCount = false
  let title: string | null = null
  let channelTitle: string | null = null
  let channelId: string | null = null

  const contents = initialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents
  if (!Array.isArray(contents)) {
    return { isLiveFromViewCount, title, channelTitle, channelId }
  }
  for (const entry of contents) {
    const primary = entry?.videoPrimaryInfoRenderer
    if (primary) {
      if (primary?.viewCount?.videoViewCountRenderer?.isLive === true) {
        isLiveFromViewCount = true
      }
      if (!title) {
        title = extractTextRunOrSimple(primary?.title)
      }
    }
    const owner = entry?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer
    if (owner) {
      if (!channelTitle) {
        channelTitle = extractTextRunOrSimple(owner?.title)
      }
      const browseId = owner?.navigationEndpoint?.browseEndpoint?.browseId
      if (!channelId && typeof browseId === 'string' && CHANNEL_ID_RE.test(browseId)) {
        channelId = browseId
      }
    }
  }
  return { isLiveFromViewCount, title, channelTitle, channelId }
}

function extractFallbackVideoId(html: string, initialData: any): string | null {
  const endpointId = initialData?.currentVideoEndpoint?.watchEndpoint?.videoId
  if (typeof endpointId === 'string' && VIDEO_ID_RE.test(endpointId)) {
    return endpointId
  }
  const canonicalMatch = html.match(/<link rel="canonical" href="[^"]*(?:watch\?v=|\/live\/)([a-zA-Z0-9_-]{11})/i)
  if (canonicalMatch?.[1] && VIDEO_ID_RE.test(canonicalMatch[1])) {
    return canonicalMatch[1]
  }
  const ogUrlMatch = html.match(/<meta property="og:url" content="[^"]*(?:watch\?v=|\/live\/)([a-zA-Z0-9_-]{11})/i)
  if (ogUrlMatch?.[1] && VIDEO_ID_RE.test(ogUrlMatch[1])) {
    return ogUrlMatch[1]
  }
  return null
}

export function parseYouTubeLivePageHtml(html: string): YouTubeLivePageInfo {
  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)
  const clientVersionMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)

  const playerResponse = extractJsonAfterMarker(html, [
    'var ytInitialPlayerResponse =',
    'window["ytInitialPlayerResponse"] =',
    'ytInitialPlayerResponse =',
  ]) as any
  const initialData = extractJsonAfterMarker(html, [
    'var ytInitialData =',
    'window["ytInitialData"] =',
    'ytInitialData =',
  ]) as any

  const videoDetails = playerResponse?.videoDetails || {}
  const microformat = playerResponse?.microformat?.playerMicroformatRenderer || {}
  const liveDetails = microformat?.liveBroadcastDetails || {}

  const liveChatRenderer = initialData?.contents?.twoColumnWatchNextResults?.conversationBar?.liveChatRenderer
  const liveChatDisabled = Boolean(initialData?.contents?.twoColumnWatchNextResults?.conversationBar?.conversationBarRenderer?.availabilityMessage)
  const initialContinuation = pickContinuationFromLiveChatRenderer(liveChatRenderer)
  const watchMeta = extractWatchMetadataFromData(initialData)

  const hasPlayerDetails = typeof videoDetails.videoId === 'string' && VIDEO_ID_RE.test(videoDetails.videoId)
  const videoId = hasPlayerDetails
    ? videoDetails.videoId
    : extractFallbackVideoId(html, initialData)
  const isLiveContent = Boolean(videoDetails.isLiveContent || videoDetails.isLive || liveDetails.isLiveNow)
  const isUpcoming = Boolean(videoDetails.isUpcoming)
  const hasActiveLiveChat = Boolean(liveChatRenderer && !liveChatRenderer.isReplay && initialContinuation)

  let isLiveNow: boolean
  if (liveDetails.isLiveNow === true || videoDetails.isLive === true) {
    isLiveNow = true
  } else if (liveDetails.isLiveNow === false || videoDetails.isLive === false || Boolean(liveDetails.endTimestamp) || isUpcoming) {
    isLiveNow = false
  } else if (!hasPlayerDetails) {
    // Anonymous GET sometimes gets playabilityStatus=LOGIN_REQUIRED (empty videoDetails)
    // while ytInitialData still contains live view count and active liveChatRenderer.
    isLiveNow = Boolean(watchMeta.isLiveFromViewCount || hasActiveLiveChat)
  } else {
    isLiveNow = Boolean(isLiveContent && !isUpcoming && !liveDetails.endTimestamp)
  }

  const viewerCount = extractViewerCountFromData(initialData)
  const likeCount = extractLikeCountFromData(initialData)

  return {
    apiKey: apiKeyMatch?.[1] || null,
    clientVersion: clientVersionMatch?.[1] || DEFAULT_INNERTUBE_CLIENT_VERSION,
    videoId,
    isLive: isLiveNow,
    isUpcoming,
    channelId: typeof videoDetails.channelId === 'string' && videoDetails.channelId
      ? videoDetails.channelId
      : watchMeta.channelId,
    channelTitle: typeof videoDetails.author === 'string' && videoDetails.author
      ? videoDetails.author
      : watchMeta.channelTitle,
    title: typeof videoDetails.title === 'string' && videoDetails.title
      ? videoDetails.title
      : watchMeta.title,
    viewerCount,
    likeCount,
    initialContinuation,
    liveChatDisabled,
  }
}

/**
 * Strictly anonymous fetch (zero cookies, zero auth headers, credentials: 'omit').
 */
export async function fetchAnonymous(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.delete('cookie')
  headers.delete('authorization')
  if (!headers.has('User-Agent')) headers.set('User-Agent', ANONYMOUS_USER_AGENT)
  if (!headers.has('Accept-Language')) headers.set('Accept-Language', 'en-US,en;q=0.9,id;q=0.8')

  return await fetchFn(url, {
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    headers,
    signal: init.signal ?? AbortSignal.timeout(12_000),
  })
}

export async function fetchYouTubeLivePageAnonymous(
  target: YouTubeTarget,
  fetchFn: typeof fetch,
): Promise<YouTubeLivePageInfo> {
  const url = targetToLivePageUrl(target)
  const res = await fetchAnonymous(fetchFn, url, {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' },
  })
  if (!res.ok) {
    throw new Error(`YouTube live page HTTP ${res.status}`)
  }
  const html = await res.text()
  return parseYouTubeLivePageHtml(html)
}
