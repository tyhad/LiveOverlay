import type {
  ChatBadge,
  ChatEventKind,
  ChatHighlight,
  ChatMessageRun,
  ChatModerateDeletePayload,
  PlatformStatus,
} from '../chat-types'
import { logError, logInfo } from '../error-log'
import {
  fetchInnerTubeLiveChat,
  parseInnerTubeActions,
  type InnerTubeContinuationType,
} from './youtube-innertube'
import { fetchYouTubeLivePageAnonymous, parseYouTubeTarget, type YouTubeTarget } from './youtube-target'

export type YouTubeMode = 'innertube' | 'api'

export interface YouTubeConnectorConfig {
  mode?: YouTubeMode
  target?: string
  apiKey?: string
  videoId?: string
  channelId?: string
  pollIntervalMs?: number
  apiPollIntervalMs?: number
  autoFallbackToApi?: boolean
}

export interface YouTubeChatPayload {
  platform: 'youtube'
  id: string
  author: string
  authorId?: string
  authorColor?: string
  message: string
  ts: number
  avatar?: string
  badges?: ChatBadge[]
  runs?: ChatMessageRun[]
  kind?: ChatEventKind
  highlight?: ChatHighlight
}

export interface YouTubeStatsPayload {
  platform?: string
  username?: string
  displayName?: string
  viewerCount?: number
  followerCount?: number
  likeCount?: number
  isLive?: boolean
}

export interface YouTubeConnectorOptions {
  onChat: (payload: YouTubeChatPayload) => void
  onModerateDelete?: (payload: ChatModerateDeletePayload) => void
  onStats?: (stats: YouTubeStatsPayload) => Promise<void> | void
  fetchFn?: typeof fetch
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
}

const INNERTUBE_FALLBACK_THRESHOLD = 3
const INITIAL_STALE_WINDOW_MS = 15_000
const ALL_CHAT_SWITCH_DELAY_MS = 200
const INVALIDATION_ACTIVE_POLL_MS = 1_200
const INVALIDATION_IDLE_POLL_MS = 1_500
const INVALIDATION_QUIET_POLL_MS = 2_000
const INVALIDATION_SLEEP_POLL_MS = 2_500
const TIMED_MAX_POLL_MS = 5_000
const DEFAULT_API_POLL_MS = 7_000
const MIN_API_POLL_MS = 5_000
const MAX_API_POLL_MS = 60_000

export class YouTubeConnector {
  private config: YouTubeConnectorConfig | null = null
  private parsedTarget: YouTubeTarget | null = null
  private fetchFn: typeof fetch
  private now: () => number
  private schedule: (fn: () => void, ms: number) => unknown
  private cancel: (id: unknown) => void

  private chatTimer: unknown = null
  private statsTimer: unknown = null
  private chatBackoffAttempt = 0
  private statsBackoffAttempt = 0
  private generation = 0

  // Shared / API state
  private activeMode: YouTubeMode = 'innertube'
  private cachedVideoId: string | null = null
  private activeLiveChatId: string | null = null
  private pageToken: string | null = null
  private seenMessageIds = new Set<string>()
  private seenMessageOrder: string[] = []
  private quotaDate = ''
  private quotaUnitsUsedToday = 0
  private cachedSubCount: number | null = null
  private cachedHandle: string | null = null
  private cachedSubLastFetched = 0

  // InnerTube state
  private itApiKey: string | null = null
  private itClientVersion = '2.20260101.01.00'
  private itContinuation: string | null = null
  private itSwitchedToAllChat = false
  private itEmptyPolls = 0
  private itInitialBatchPending = true
  private itConnectStartedAt = 0
  private itConsecutiveErrors = 0

  private status: PlatformStatus = {
    enabled: false,
    running: false,
    isLive: false,
    lastError: null,
    lastSuccessAt: null,
    quotaUnitsUsedToday: 0,
    activeMode: 'innertube',
    resolvedVideoId: null,
  }

  constructor(private options: YouTubeConnectorOptions) {
    this.fetchFn = options.fetchFn || globalThis.fetch.bind(globalThis)
    this.now = options.now || Date.now
    this.schedule = options.setTimeout || setTimeout
    this.cancel = options.clearTimeout || ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
    this.resetQuotaDateIfNeeded()
  }

  getStatus(): PlatformStatus {
    this.resetQuotaDateIfNeeded()
    return {
      ...this.status,
      quotaUnitsUsedToday: this.quotaUnitsUsedToday,
      activeMode: this.activeMode,
      resolvedVideoId: this.cachedVideoId,
    }
  }

  private resetQuotaDateIfNeeded(): void {
    const today = new Date(this.now()).toISOString().slice(0, 10)
    if (this.quotaDate !== today) {
      this.quotaDate = today
      this.quotaUnitsUsedToday = 0
    }
  }

  private addQuota(units: number): void {
    this.resetQuotaDateIfNeeded()
    this.quotaUnitsUsedToday += units
    this.status.quotaUnitsUsedToday = this.quotaUnitsUsedToday
  }

  private markSeen(id: string): boolean {
    if (!id || this.seenMessageIds.has(id)) return false
    this.seenMessageIds.add(id)
    this.seenMessageOrder.push(id)
    while (this.seenMessageOrder.length > 5_000) {
      const oldest = this.seenMessageOrder.shift()
      if (oldest) this.seenMessageIds.delete(oldest)
    }
    return true
  }

  private resolveSafeApiPollFloor(): number {
    const raw = Number(this.config?.apiPollIntervalMs)
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_API_POLL_MS
    return Math.max(MIN_API_POLL_MS, Math.min(MAX_API_POLL_MS, Math.floor(raw)))
  }

  private hasCompleteApiConfig(): boolean {
    const hasKey = Boolean(this.config?.apiKey?.trim())
    const hasTarget = Boolean(this.parsedTarget || this.cachedVideoId || this.config?.videoId?.trim() || this.config?.channelId?.trim())
    return hasKey && hasTarget
  }

  start(config: YouTubeConnectorConfig): void {
    const requestedMode: YouTubeMode = config.mode === 'api' ? 'api' : 'innertube'
    const rawTarget = (config.target || config.videoId || config.channelId || '').trim()
    const target = parseYouTubeTarget(rawTarget)
    const apiKey = (config.apiKey || '').trim()

    if (!target) {
      this.status.enabled = true
      this.status.running = false
      this.status.isLive = false
      this.status.activeMode = requestedMode
      this.status.lastError = 'YouTube @handle, Video ID, Channel ID, or live URL is required'
      this.stopTimers()
      return
    }

    if (requestedMode === 'api' && !apiKey) {
      this.status.enabled = true
      this.status.running = false
      this.status.isLive = false
      this.status.activeMode = 'api'
      this.status.lastError = 'YouTube API key is required for Data API v3 mode'
      this.stopTimers()
      return
    }

    this.stopTimers()
    this.generation++
    const gen = this.generation

    this.config = {
      mode: requestedMode,
      target: rawTarget,
      apiKey,
      videoId: config.videoId?.trim() || (target.kind === 'video' ? target.videoId : ''),
      channelId: config.channelId?.trim() || (target.kind === 'channel' ? target.channelId : ''),
      pollIntervalMs: Math.max(10_000, Number(config.pollIntervalMs) || 30_000),
      apiPollIntervalMs: Math.max(MIN_API_POLL_MS, Math.min(MAX_API_POLL_MS, Number(config.apiPollIntervalMs) || DEFAULT_API_POLL_MS)),
      autoFallbackToApi: config.autoFallbackToApi !== false,
    }
    this.parsedTarget = target
    this.activeMode = requestedMode
    this.status.enabled = true
    this.status.running = false
    this.status.lastError = null
    this.status.activeMode = requestedMode
    this.chatBackoffAttempt = 0
    this.statsBackoffAttempt = 0
    this.itConsecutiveErrors = 0
    this.itContinuation = null
    this.itSwitchedToAllChat = false
    this.itEmptyPolls = 0
    this.itApiKey = null
    this.itInitialBatchPending = true
    this.itConnectStartedAt = this.now()

    const nextVideoId = target.kind === 'video' ? target.videoId : (this.config.videoId || null)
    if (nextVideoId !== this.cachedVideoId) {
      this.cachedVideoId = nextVideoId
      this.activeLiveChatId = null
      this.pageToken = null
    }
    this.status.resolvedVideoId = this.cachedVideoId

    if (requestedMode === 'innertube') {
      void this.runInnerTubeBootstrap(gen)
    } else {
      void this.runApiStatsLoop(gen)
      void this.runApiChatLoop(gen)
    }
  }

  stop(): void {
    this.generation++
    this.status.enabled = false
    this.status.running = false
    this.status.isLive = false
    this.status.viewerCount = 0
    this.stopTimers()
    this.config = null
    this.parsedTarget = null
    this.chatBackoffAttempt = 0
    this.statsBackoffAttempt = 0
    this.itConsecutiveErrors = 0
    this.itContinuation = null
    this.itSwitchedToAllChat = false
    this.itEmptyPolls = 0
    this.itApiKey = null
  }

  private stopTimers(): void {
    if (this.chatTimer !== null) {
      this.cancel(this.chatTimer)
      this.chatTimer = null
    }
    if (this.statsTimer !== null) {
      this.cancel(this.statsTimer)
      this.statsTimer = null
    }
  }

  private switchToApiFallback(gen: number, reason: string): boolean {
    if (gen !== this.generation || !this.status.enabled || !this.config) return false
    if (this.config.autoFallbackToApi === false || !this.hasCompleteApiConfig()) {
      return false
    }
    this.stopTimers()
    this.activeMode = 'api'
    this.status.activeMode = 'api'
    this.status.lastError = `InnerTube failed (${reason}); switched to Data API v3 fallback`
    this.chatBackoffAttempt = 0
    this.statsBackoffAttempt = 0
    logInfo('youtube.connector', 'AUTO_FALLBACK_TO_API', { reason, videoId: this.cachedVideoId })
    void this.runApiStatsLoop(gen)
    void this.runApiChatLoop(gen)
    return true
  }

  // ─── Anonymous InnerTube Mode (Default, 0 Quota) ──────────────────────────

  private async runInnerTubeBootstrap(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.parsedTarget || !this.config) return

    let nextDelay = this.config.pollIntervalMs || 30_000
    try {
      const info = await fetchYouTubeLivePageAnonymous(this.parsedTarget, this.fetchFn)
      if (gen !== this.generation || !this.status.enabled) return

      this.itConsecutiveErrors = 0
      this.statsBackoffAttempt = 0
      if (info.videoId) {
        this.cachedVideoId = info.videoId
        this.status.resolvedVideoId = info.videoId
      }

      if (!info.isLive || !info.apiKey || !info.initialContinuation) {
        this.status.running = true
        this.status.isLive = false
        this.status.viewerCount = 0
        this.status.lastError = info.isUpcoming
          ? 'YouTube stream is scheduled (upcoming), waiting for live chat'
          : (info.liveChatDisabled ? 'Live chat is disabled for this stream' : 'No active YouTube live stream found')
        this.itContinuation = null
        Promise.resolve(this.options.onStats?.({ isLive: false })).catch((err) => {
          logError('youtube.onStats', err, { videoId: this.cachedVideoId })
        })
        this.statsTimer = this.schedule(() => {
          this.statsTimer = null
          void this.runInnerTubeBootstrap(gen)
        }, nextDelay)
        return
      }

      this.itApiKey = info.apiKey
      this.itClientVersion = info.clientVersion
      this.itContinuation = info.initialContinuation
      this.itSwitchedToAllChat = false
      this.itEmptyPolls = 0
      this.itInitialBatchPending = true
      this.itConnectStartedAt = this.now()

      this.status.running = true
      this.status.isLive = true
      this.status.lastSuccessAt = new Date(this.now()).toISOString()
      this.status.lastError = null
      if (info.viewerCount !== null) this.status.viewerCount = info.viewerCount

      Promise.resolve(
        this.options.onStats?.({
          platform: 'YouTube Live',
          username: this.parsedTarget.kind === 'handle'
            ? this.parsedTarget.handle
            : (info.channelTitle || info.channelId || info.videoId || ''),
          displayName: info.channelTitle || info.title || info.videoId || 'YouTube Live',
          isLive: true,
          ...(info.viewerCount !== null ? { viewerCount: info.viewerCount } : {}),
          ...(info.likeCount !== null ? { likeCount: info.likeCount } : {}),
        }),
      ).catch((err) => {
        logError('youtube.onStats', err, { videoId: this.cachedVideoId })
      })

      void this.runInnerTubeChatLoop(gen)
      this.statsTimer = this.schedule(() => {
        this.statsTimer = null
        void this.runInnerTubeStatsRefresh(gen)
      }, nextDelay)
    } catch (err) {
      if (gen !== this.generation || !this.status.enabled) return
      const msg = err instanceof Error ? err.message : String(err)
      this.status.lastError = msg
      this.statsBackoffAttempt++
      this.itConsecutiveErrors++
      logError('youtube.innertube.bootstrap', err, { videoId: this.cachedVideoId, attempt: this.itConsecutiveErrors })

      if (this.itConsecutiveErrors >= INNERTUBE_FALLBACK_THRESHOLD && this.switchToApiFallback(gen, msg)) {
        return
      }

      nextDelay = Math.min(300_000, (this.config.pollIntervalMs || 30_000) * Math.pow(2, Math.min(this.statsBackoffAttempt - 1, 3)))
      this.statsTimer = this.schedule(() => {
        this.statsTimer = null
        void this.runInnerTubeBootstrap(gen)
      }, nextDelay)
    }
  }

  private async runInnerTubeStatsRefresh(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.parsedTarget || !this.config || this.activeMode !== 'innertube') return

    const nextDelay = this.config.pollIntervalMs || 30_000
    try {
      const target: YouTubeTarget = this.cachedVideoId
        ? { kind: 'video', videoId: this.cachedVideoId }
        : this.parsedTarget
      const info = await fetchYouTubeLivePageAnonymous(target, this.fetchFn)
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'innertube') return

      if (!info.isLive) {
        // Anonymous HTML fetches occasionally hit LOGIN_REQUIRED; do NOT tear down
        // a healthy chat loop from stats refresh. Chat loop detects real stream end.
        return
      }

      if (info.viewerCount !== null) this.status.viewerCount = info.viewerCount
      Promise.resolve(
        this.options.onStats?.({
          platform: 'YouTube Live',
          username: this.parsedTarget.kind === 'handle'
            ? this.parsedTarget.handle
            : (info.channelTitle || info.channelId || info.videoId || ''),
          displayName: info.channelTitle || info.title || info.videoId || 'YouTube Live',
          isLive: true,
          ...(info.viewerCount !== null ? { viewerCount: info.viewerCount } : {}),
          ...(info.likeCount !== null ? { likeCount: info.likeCount } : {}),
        }),
      ).catch((err) => {
        logError('youtube.onStats', err, { videoId: this.cachedVideoId })
      })
    } catch {
      // Best-effort stats refresh; chat loop tracks fatal errors.
    }

    if (gen === this.generation && this.status.enabled && this.activeMode === 'innertube') {
      this.statsTimer = this.schedule(() => {
        this.statsTimer = null
        void this.runInnerTubeStatsRefresh(gen)
      }, nextDelay)
    }
  }

  private computeInnerTubePollDelay(contType: InnerTubeContinuationType, timeoutMs: number | null): number {
    if (contType === 'invalidation') {
      const target = this.itEmptyPolls === 0
        ? INVALIDATION_ACTIVE_POLL_MS
        : this.itEmptyPolls <= 2
          ? INVALIDATION_IDLE_POLL_MS
          : this.itEmptyPolls === 3
            ? INVALIDATION_QUIET_POLL_MS
            : INVALIDATION_SLEEP_POLL_MS
      return timeoutMs !== null ? Math.min(target, Math.max(1_000, timeoutMs)) : target
    }
    return Math.max(1_000, Math.min(TIMED_MAX_POLL_MS, timeoutMs ?? 3_000))
  }

  private async runInnerTubeChatLoop(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.config || this.activeMode !== 'innertube') return
    if (!this.itApiKey || !this.itContinuation) {
      this.statsTimer = this.schedule(() => {
        this.statsTimer = null
        void this.runInnerTubeBootstrap(gen)
      }, 5_000)
      return
    }

    let nextDelay = 3_000
    try {
      const data = await fetchInnerTubeLiveChat({
        apiKey: this.itApiKey,
        clientVersion: this.itClientVersion,
        continuation: this.itContinuation,
        fetchFn: this.fetchFn,
      })
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'innertube') return

      const parsed = parseInnerTubeActions(data, this.now())
      this.itConsecutiveErrors = 0
      this.chatBackoffAttempt = 0
      this.status.lastSuccessAt = new Date(this.now()).toISOString()
      this.status.lastError = null

      const isInitial = this.itInitialBatchPending
      this.itInitialBatchPending = false

      for (const chat of parsed.chats) {
        if (!this.markSeen(chat.id)) continue
        if (isInitial && chat.ts < this.itConnectStartedAt - INITIAL_STALE_WINDOW_MS) {
          continue
        }
        this.options.onChat(chat)
      }

      for (const del of parsed.deletes) {
        this.options.onModerateDelete?.(del)
      }

      if (parsed.ended || !parsed.nextContinuation) {
        this.status.isLive = false
        this.itContinuation = null
        Promise.resolve(this.options.onStats?.({ isLive: false })).catch((err) => {
          logError('youtube.onStats', err, { videoId: this.cachedVideoId })
        })
        this.statsTimer = this.schedule(() => {
          this.statsTimer = null
          void this.runInnerTubeBootstrap(gen)
        }, this.config.pollIntervalMs || 30_000)
        return
      }

      this.itEmptyPolls = parsed.chats.length > 0 ? 0 : this.itEmptyPolls + 1

      if (!this.itSwitchedToAllChat && parsed.allChatContinuation) {
        this.itSwitchedToAllChat = true
        this.itContinuation = parsed.allChatContinuation
        // Treat the All-Chat reload response as an initial batch too so older
        // messages hidden by Top Chat before connect time do not flood the overlay.
        this.itInitialBatchPending = true
        nextDelay = ALL_CHAT_SWITCH_DELAY_MS
      } else {
        this.itContinuation = parsed.nextContinuation
        nextDelay = this.computeInnerTubePollDelay(parsed.continuationType, parsed.timeoutMs)
      }
    } catch (err) {
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'innertube') return
      const msg = err instanceof Error ? err.message : String(err)
      this.status.lastError = msg
      this.chatBackoffAttempt++
      this.itConsecutiveErrors++
      logError('youtube.innertube.chat', err, { videoId: this.cachedVideoId, attempt: this.itConsecutiveErrors })

      if (this.itConsecutiveErrors >= INNERTUBE_FALLBACK_THRESHOLD && this.switchToApiFallback(gen, msg)) {
        return
      }

      nextDelay = Math.min(60_000, 3_000 * Math.pow(2, Math.min(this.chatBackoffAttempt - 1, 4)))
      console.warn(`[youtube-connector] InnerTube chat error (attempt ${this.chatBackoffAttempt}):`, msg)
    }

    if (gen === this.generation && this.status.enabled && this.activeMode === 'innertube') {
      this.chatTimer = this.schedule(() => {
        this.chatTimer = null
        void this.runInnerTubeChatLoop(gen)
      }, nextDelay)
    }
  }

  // ─── Optional Data API v3 Fallback Mode (0 search.list, safe 5–10s poll) ──

  private async resolveVideoIdWithoutSearch(): Promise<string | null> {
    if (!this.config) return null
    if (this.cachedVideoId) return this.cachedVideoId
    if (this.parsedTarget?.kind === 'video') {
      this.cachedVideoId = this.parsedTarget.videoId
      this.status.resolvedVideoId = this.cachedVideoId
      return this.cachedVideoId
    }
    if (this.config.videoId) {
      this.cachedVideoId = this.config.videoId
      this.status.resolvedVideoId = this.cachedVideoId
      return this.cachedVideoId
    }
    // Resolve @handle or channelId via public /live HTML (0 API quota units, no search.list!)
    const target: YouTubeTarget | null = this.parsedTarget
      || (this.config.channelId ? { kind: 'channel', channelId: this.config.channelId } : null)
    if (!target) return null

    const info = await fetchYouTubeLivePageAnonymous(target, this.fetchFn)
    if (info.videoId) {
      this.cachedVideoId = info.videoId
      this.status.resolvedVideoId = info.videoId
      return info.videoId
    }
    return null
  }

  private async fetchChannelDetails(channelId: string, apiKey: string): Promise<{ subscriberCount?: number; handle?: string }> {
    const now = this.now()
    if (this.cachedSubCount !== null && now - this.cachedSubLastFetched < 300_000) {
      return { subscriberCount: this.cachedSubCount, handle: this.cachedHandle ?? undefined }
    }
    try {
      this.addQuota(1)
      const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(channelId)}&key=${encodeURIComponent(apiKey)}`
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10_000) })
      if (res.ok) {
        const data = await res.json() as {
          items?: {
            snippet?: { customUrl?: string }
            statistics?: { subscriberCount?: string }
          }[]
        }
        const item = data.items?.[0]
        const subCount = Number(item?.statistics?.subscriberCount)
        const handle = item?.snippet?.customUrl
        if (Number.isFinite(subCount)) {
          this.cachedSubCount = subCount
          this.cachedSubLastFetched = now
        }
        if (handle) this.cachedHandle = handle
        return { subscriberCount: Number.isFinite(subCount) ? subCount : undefined, handle: handle ?? undefined }
      }
    } catch {
      // Best-effort
    }
    return { subscriberCount: this.cachedSubCount ?? undefined, handle: this.cachedHandle ?? undefined }
  }

  private async runApiStatsLoop(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.config || this.activeMode !== 'api') return

    let nextDelay = this.config.pollIntervalMs || 30_000
    try {
      const apiKey = this.config.apiKey || ''
      const videoId = await this.resolveVideoIdWithoutSearch()
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'api') return

      if (!videoId) {
        this.status.running = true
        this.status.isLive = false
        this.status.lastError = 'No active live broadcast found for this channel'
        this.statsBackoffAttempt++
        nextDelay = Math.min(300_000, nextDelay * Math.pow(2, Math.min(this.statsBackoffAttempt - 1, 4)))
      } else {
        // Fetch video details (cost: 1 unit)
        this.addQuota(1)
        const videoUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails,statistics&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`
        const res = await this.fetchFn(videoUrl, { signal: AbortSignal.timeout(10_000) })
        if (!res.ok) {
          const errBody = await res.text()
          if (res.status === 403) throw new Error(`YouTube 403 Quota/Forbidden: ${errBody.slice(0, 200)}`)
          throw new Error(`YouTube videos API ${res.status}: ${errBody.slice(0, 200)}`)
        }

        const data = await res.json() as {
          items?: {
            snippet?: { channelTitle?: string; title?: string; channelId?: string }
            liveStreamingDetails?: {
              concurrentViewers?: string
              activeLiveChatId?: string
              actualEndTime?: string
            }
            statistics?: { likeCount?: string }
          }[]
        }

        const item = data.items?.[0]
        if (!item || item.liveStreamingDetails?.actualEndTime) {
          this.cachedVideoId = null
          this.status.resolvedVideoId = null
          this.activeLiveChatId = null
          this.pageToken = null
          this.status.running = true
          this.status.isLive = false
          this.status.viewerCount = 0
          this.status.lastError = `Video ${videoId} is no longer live`
          Promise.resolve(this.options.onStats?.({ isLive: false })).catch((err) => {
            logError('youtube.onStats', err, { videoId })
          })
        } else {
          const snippet = item.snippet || {}
          const lsd = item.liveStreamingDetails || {}
          const viewerCount = Number(lsd.concurrentViewers) || 0
          const likeCount = Number(item.statistics?.likeCount)
          const activeChannelId = snippet.channelId || this.config.channelId || ''

          let followerCount: number | undefined
          let channelHandle: string | undefined
          if (activeChannelId) {
            const details = await this.fetchChannelDetails(activeChannelId, apiKey)
            followerCount = details.subscriberCount
            channelHandle = details.handle
          }

          const newLiveChatId = lsd.activeLiveChatId || null
          const hadNoChat = !this.activeLiveChatId
          this.activeLiveChatId = newLiveChatId

          this.status.running = true
          this.status.isLive = true
          this.status.viewerCount = viewerCount
          this.status.lastSuccessAt = new Date(this.now()).toISOString()
          this.status.lastError = null
          this.statsBackoffAttempt = 0

          Promise.resolve(
            this.options.onStats?.({
              platform: 'YouTube Live',
              username: channelHandle || snippet.channelTitle || activeChannelId || videoId,
              displayName: snippet.channelTitle || snippet.title || videoId,
              viewerCount,
              isLive: true,
              ...(followerCount !== undefined ? { followerCount } : {}),
              ...(Number.isFinite(likeCount) ? { likeCount } : {}),
            }),
          ).catch((err) => {
            logError('youtube.onStats', err, { videoId })
          })

          if (hadNoChat && newLiveChatId) {
            if (this.chatTimer !== null) {
              this.cancel(this.chatTimer)
              this.chatTimer = null
            }
            void this.runApiChatLoop(gen)
          }
        }
      }
    } catch (err) {
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'api') return
      const msg = err instanceof Error ? err.message : String(err)
      this.status.lastError = msg
      this.statsBackoffAttempt++
      nextDelay = msg.includes('403')
        ? 300_000
        : Math.min(300_000, nextDelay * Math.pow(2, Math.min(this.statsBackoffAttempt - 1, 4)))
      console.warn(`[youtube-connector] Stats poll error (attempt ${this.statsBackoffAttempt}):`, msg)
    }

    if (gen === this.generation && this.status.enabled && this.activeMode === 'api') {
      this.statsTimer = this.schedule(() => {
        this.statsTimer = null
        void this.runApiStatsLoop(gen)
      }, nextDelay)
    }
  }

  private async runApiChatLoop(gen: number): Promise<void> {
    if (gen !== this.generation || !this.status.enabled || !this.config || this.activeMode !== 'api') return

    const safeFloor = this.resolveSafeApiPollFloor()
    let nextDelay = safeFloor
    if (!this.activeLiveChatId) {
      this.chatTimer = this.schedule(() => {
        this.chatTimer = null
        void this.runApiChatLoop(gen)
      }, safeFloor)
      return
    }

    try {
      const apiKey = this.config.apiKey || ''
      this.addQuota(5)
      const pageTokenParam = this.pageToken ? `&pageToken=${encodeURIComponent(this.pageToken)}` : ''
      const url = `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(this.activeLiveChatId)}&part=snippet,authorDetails&maxResults=2000${pageTokenParam}&key=${encodeURIComponent(apiKey)}`

      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10_000) })
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'api') return

      if (!res.ok) {
        const errBody = await res.text()
        if (res.status === 403) throw new Error(`YouTube 403 Quota/Forbidden in chat: ${errBody.slice(0, 200)}`)
        if (res.status === 404 || errBody.includes('liveChatEnded')) {
          this.activeLiveChatId = null
          this.pageToken = null
          throw new Error('Live chat has ended or not found')
        }
        throw new Error(`YouTube chat API ${res.status}: ${errBody.slice(0, 200)}`)
      }

      const data = await res.json() as {
        pollingIntervalMillis?: number
        nextPageToken?: string
        items?: {
          id?: string
          snippet?: {
            type?: string
            publishedAt?: string
            displayMessage?: string
            textMessageDetails?: { messageText?: string }
            superChatDetails?: { amountDisplayString?: string; userComment?: string; tier?: number }
            superStickerDetails?: { amountDisplayString?: string; superStickerMetadata?: { altText?: string } }
            newSponsorDetails?: { memberLevelName?: string; isUpgrade?: boolean }
            memberMilestoneChatDetails?: { memberLevelName?: string; memberMonth?: number; userComment?: string }
          }
          authorDetails?: {
            channelId?: string
            displayName?: string
            profileImageUrl?: string
            isVerified?: boolean
            isChatOwner?: boolean
            isChatModerator?: boolean
            isChatSponsor?: boolean
          }
        }[]
      }

      this.status.lastSuccessAt = new Date(this.now()).toISOString()
      this.status.lastError = null
      this.chatBackoffAttempt = 0
      this.pageToken = data.nextPageToken || this.pageToken

      const items = data.items || []
      for (const item of items) {
        const id = item.id
        if (!id || !this.markSeen(id)) continue

        const ad = item.authorDetails
        const sn = item.snippet
        const author = ad?.displayName || 'viewer'
        const authorId = typeof ad?.channelId === 'string' && ad.channelId.trim() ? ad.channelId.trim() : undefined
        const avatar = typeof ad?.profileImageUrl === 'string' && ad.profileImageUrl.trim() ? ad.profileImageUrl.trim() : undefined
        const badges: ChatBadge[] = []
        if (ad?.isChatOwner) badges.push({ type: 'owner', label: 'HOST' })
        if (ad?.isChatModerator) badges.push({ type: 'mod', label: 'MOD' })
        if (ad?.isChatSponsor) badges.push({ type: 'sub', label: 'MEMBER' })
        if (ad?.isVerified) badges.push({ type: 'verified', label: '✓' })

        let kind: ChatEventKind = 'chat'
        let highlight: ChatHighlight | undefined
        if (sn?.superChatDetails) {
          kind = 'superchat'
          highlight = {
            label: 'SUPER CHAT',
            ...(sn.superChatDetails.amountDisplayString ? { amountText: sn.superChatDetails.amountDisplayString } : {}),
            accentColor: '#f59e0b',
          }
        } else if (sn?.superStickerDetails) {
          kind = 'sticker'
          highlight = {
            label: 'SUPER STICKER',
            ...(sn.superStickerDetails.amountDisplayString ? { amountText: sn.superStickerDetails.amountDisplayString } : {}),
            accentColor: '#f59e0b',
          }
        } else if (sn?.newSponsorDetails || sn?.memberMilestoneChatDetails) {
          kind = 'membership'
          const level = sn.newSponsorDetails?.memberLevelName || sn.memberMilestoneChatDetails?.memberLevelName || ''
          const months = sn.memberMilestoneChatDetails?.memberMonth
          const systemMessage = months
            ? `Member for ${months} months${level ? ` (${level})` : ''}`
            : (level ? `New ${level} member` : 'New member')
          highlight = { label: 'MEMBER', systemMessage, accentColor: '#10b981' }
        }

        const message = sn?.displayMessage ||
          sn?.superChatDetails?.userComment ||
          sn?.memberMilestoneChatDetails?.userComment ||
          sn?.superStickerDetails?.superStickerMetadata?.altText ||
          sn?.textMessageDetails?.messageText ||
          highlight?.systemMessage ||
          highlight?.amountText ||
          ''
        const ts = sn?.publishedAt ? Date.parse(sn.publishedAt) : this.now()

        this.options.onChat({
          platform: 'youtube',
          id,
          author,
          ...(authorId ? { authorId } : {}),
          message,
          ts: Number.isFinite(ts) ? ts : this.now(),
          ...(avatar ? { avatar } : {}),
          ...(badges.length > 0 ? { badges } : {}),
          kind,
          ...(highlight ? { highlight } : {}),
        })
      }

      nextDelay = Math.max(safeFloor, Number(data.pollingIntervalMillis) || safeFloor)
    } catch (err) {
      if (gen !== this.generation || !this.status.enabled || this.activeMode !== 'api') return
      const msg = err instanceof Error ? err.message : String(err)
      this.status.lastError = msg
      this.chatBackoffAttempt++
      nextDelay = msg.includes('403')
        ? 300_000
        : Math.min(60_000, 3_000 * Math.pow(2, Math.min(this.chatBackoffAttempt - 1, 4)))
      console.warn(`[youtube-connector] Chat loop error (attempt ${this.chatBackoffAttempt}):`, msg)
    }

    if (gen === this.generation && this.status.enabled && this.activeMode === 'api') {
      this.chatTimer = this.schedule(() => {
        this.chatTimer = null
        void this.runApiChatLoop(gen)
      }, nextDelay)
    }
  }
}
