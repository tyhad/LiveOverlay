export type ChatPlatform = 'tiktok' | 'youtube' | 'twitch'

export interface ChatBadge {
  type: 'owner' | 'mod' | 'vip' | 'sub' | 'gifter' | 'fan' | 'verified'
  label: string
  iconUrl?: string
}

export type ChatMessageRun =
  | { type: 'text'; text: string }
  | { type: 'emote'; id?: string; name: string; url: string; isSticker?: boolean }

export type ChatEventKind =
  | 'chat'
  | 'superchat'
  | 'sticker'
  | 'membership'
  | 'gift'
  | 'bits'
  | 'raid'
  | 'announcement'

export interface ChatHighlight {
  label: string
  amountText?: string
  accentColor?: string
  systemMessage?: string
}

export interface ChatModerateDeletePayload {
  platform: ChatPlatform
  id?: string
  author?: string
  authorId?: string
  clearAll?: boolean
}

export interface ChatEvent {
  seq: number
  id: string
  platform: ChatPlatform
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

export interface TopViewerEntry {
  rank: number
  author: string
  score: number
  avatar?: string
  badges?: ChatBadge[]
}

export interface FollowerEvent {
  seq: number
  id: string
  platform: ChatPlatform
  author: string
  avatar?: string
  badges?: ChatBadge[]
  ts: number
}

export interface NotifSnapshot {
  state: 'idle' | 'showing'
  seq: number
  author: string
  authorId?: string
  authorColor?: string
  message: string
  platform: ChatPlatform | ''
  avatar?: string
  badges?: ChatBadge[]
  runs?: ChatMessageRun[]
  kind?: ChatEventKind
  highlight?: ChatHighlight
  showUntil: number
  queueLength: number
  /** Mode review dari Control Panel: antrean live di-pause sementara. */
  reviewing: boolean
  /** Posisi history saat reviewing (0-based); -1 kalau tidak reviewing. */
  reviewIndex: number
  reviewTotal: number
}

export interface PlatformStatus {
  enabled: boolean
  running: boolean
  isLive: boolean
  lastError: string | null
  lastSuccessAt: string | null
  /** Viewer count reported by this platform's most recent stats event. */
  viewerCount?: number
  quotaUnitsUsedToday?: number
  activeMode?: 'innertube' | 'api'
  resolvedVideoId?: string | null
}
