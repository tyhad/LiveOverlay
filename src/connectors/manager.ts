import type { ChatModerateDeletePayload, ChatPlatform, PlatformStatus } from '../chat-types'
import type { PlatformConfigV2 } from '../platform-config'
import type { ChatHub } from '../chat-hub'
import { TikTokConnector } from './tiktok'
import { YouTubeConnector } from './youtube'
import { TwitchConnector, type WebSocketLike } from './twitch'

export interface ConnectorManagerOptions {
  chatHub: ChatHub
  onStatsUpdate: (stats: Record<string, any>) => Promise<void> | void
  onModerateDelete?: (payload: ChatModerateDeletePayload) => void
  tiktokConnectionFactory?: (username: string, options?: any) => any
  youtubeFetchFn?: typeof fetch
  twitchWsFactory?: (url: string) => WebSocketLike
}

export class ConnectorManager {
  private tiktok: TikTokConnector
  private youtube: YouTubeConnector
  private twitch: TwitchConnector
  private lastAppliedSig: Record<ChatPlatform, string> = { tiktok: '', youtube: '', twitch: '' }

  constructor(options: ConnectorManagerOptions) {
    const handleModerateDelete = (payload: ChatModerateDeletePayload) => {
      options.chatHub.removeMessages(payload)
      options.onModerateDelete?.(payload)
    }

    this.tiktok = new TikTokConnector({
      onChat: (payload) => {
        options.chatHub.push(payload)
      },
      onTopViewers: (viewers) => {
        options.chatHub.setTopViewers(viewers)
      },
      onFollower: (payload) => {
        options.chatHub.pushFollower(payload)
      },
      onJoin: (payload) => {
        options.chatHub.pushJoin(payload)
      },
      onStats: (stats) => options.onStatsUpdate(stats),
      connectionFactory: options.tiktokConnectionFactory,
    })

    this.youtube = new YouTubeConnector({
      onChat: (payload) => {
        options.chatHub.push(payload)
      },
      onModerateDelete: handleModerateDelete,
      onStats: (stats) => options.onStatsUpdate(stats),
      fetchFn: options.youtubeFetchFn,
    })

    this.twitch = new TwitchConnector({
      onChat: (payload) => {
        options.chatHub.push(payload)
      },
      onModerateDelete: handleModerateDelete,
      onStats: (stats) => options.onStatsUpdate(stats),
      wsFactory: options.twitchWsFactory,
    })
  }

  getTikTok(): TikTokConnector {
    return this.tiktok
  }

  getYouTube(): YouTubeConnector {
    return this.youtube
  }

  getTwitch(): TwitchConnector {
    return this.twitch
  }

  private buildSig(platform: ChatPlatform, config: PlatformConfigV2): string {
    if (platform === 'tiktok') {
      return JSON.stringify({ username: config.tiktok.username })
    }
    if (platform === 'youtube') {
      return JSON.stringify({
        mode: config.youtube.mode,
        target: config.youtube.target,
        apiKey: config.youtube.apiKey,
        videoId: config.youtube.videoId,
        channelId: config.youtube.channelId,
        pollIntervalMs: config.stats.pollIntervalMs,
        apiPollIntervalMs: config.youtube.apiPollIntervalMs,
        autoFallbackToApi: config.youtube.autoFallbackToApi,
      })
    }
    return JSON.stringify({ channel: config.twitch.channel })
  }

  applyConfig(config: PlatformConfigV2): void {
    if (config.tiktok.enabled) {
      const sig = this.buildSig('tiktok', config)
      const st = this.tiktok.getStatus()
      if (!(this.lastAppliedSig.tiktok === sig && st.enabled && st.running && st.isLive)) {
        this.lastAppliedSig.tiktok = sig
        this.tiktok.start(config.tiktok.username)
      }
    } else {
      this.lastAppliedSig.tiktok = ''
      this.tiktok.stop()
    }

    if (config.youtube.enabled) {
      const sig = this.buildSig('youtube', config)
      const st = this.youtube.getStatus()
      if (!(this.lastAppliedSig.youtube === sig && st.enabled && st.running && st.isLive)) {
        this.lastAppliedSig.youtube = sig
        this.youtube.start({
          mode: config.youtube.mode,
          target: config.youtube.target,
          apiKey: config.youtube.apiKey,
          videoId: config.youtube.videoId,
          channelId: config.youtube.channelId,
          pollIntervalMs: config.stats.pollIntervalMs,
          apiPollIntervalMs: config.youtube.apiPollIntervalMs,
          autoFallbackToApi: config.youtube.autoFallbackToApi,
        })
      }
    } else {
      this.lastAppliedSig.youtube = ''
      this.youtube.stop()
    }

    if (config.twitch.enabled) {
      const sig = this.buildSig('twitch', config)
      const st = this.twitch.getStatus()
      if (!(this.lastAppliedSig.twitch === sig && st.enabled && st.running && st.isLive)) {
        this.lastAppliedSig.twitch = sig
        this.twitch.start(config.twitch.channel)
      }
    } else {
      this.lastAppliedSig.twitch = ''
      this.twitch.stop()
    }
  }

  startPlatform(platform: ChatPlatform, config: PlatformConfigV2): void {
    this.lastAppliedSig[platform] = this.buildSig(platform, config)
    if (platform === 'tiktok') {
      this.tiktok.start(config.tiktok.username)
    } else if (platform === 'youtube') {
      this.youtube.start({
        mode: config.youtube.mode,
        target: config.youtube.target,
        apiKey: config.youtube.apiKey,
        videoId: config.youtube.videoId,
        channelId: config.youtube.channelId,
        pollIntervalMs: config.stats.pollIntervalMs,
        apiPollIntervalMs: config.youtube.apiPollIntervalMs,
        autoFallbackToApi: config.youtube.autoFallbackToApi,
      })
    } else if (platform === 'twitch') {
      this.twitch.start(config.twitch.channel)
    }
  }

  stopPlatform(platform: ChatPlatform): void {
    this.lastAppliedSig[platform] = ''
    if (platform === 'tiktok') {
      this.tiktok.stop()
    } else if (platform === 'youtube') {
      this.youtube.stop()
    } else if (platform === 'twitch') {
      this.twitch.stop()
    }
  }

  stopAll(): void {
    this.lastAppliedSig = { tiktok: '', youtube: '', twitch: '' }
    this.tiktok.stop()
    this.youtube.stop()
    this.twitch.stop()
  }

  getStatus(): Record<ChatPlatform, PlatformStatus> {
    return {
      tiktok: this.tiktok.getStatus(),
      youtube: this.youtube.getStatus(),
      twitch: this.twitch.getStatus(),
    }
  }

  getPlatformStatus(platform: ChatPlatform): PlatformStatus {
    if (platform === 'tiktok') return this.tiktok.getStatus()
    if (platform === 'youtube') return this.youtube.getStatus()
    return this.twitch.getStatus()
  }
}
