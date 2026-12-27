import type { ChatEvent, ChatModerateDeletePayload, NotifSnapshot } from './chat-types'

/** Chat yang sudah sempat tampil dan boleh direview ulang dari Control Panel. */
const HISTORY_LIMIT = 100

export interface NotifQueueOptions {
  displayMs?: number
  gapMs?: number
  maxQueue?: number
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
  onChange?: (snapshot: NotifSnapshot) => void
}

type SnapshotCore = Omit<NotifSnapshot, 'reviewing' | 'reviewIndex' | 'reviewTotal'>

function matchesDeleteCriteria(
  item: Pick<ChatEvent, 'platform' | 'id' | 'author' | 'authorId'>,
  criteria: ChatModerateDeletePayload,
): boolean {
  if (item.platform !== criteria.platform) return false
  if (criteria.clearAll) return true
  if (criteria.id && item.id === criteria.id) return true
  if (criteria.authorId && item.authorId && item.authorId === criteria.authorId) return true
  if (criteria.author && item.author.toLowerCase() === criteria.author.toLowerCase()) return true
  return false
}

/** Server-owned notification state; browser sources merely observe this snapshot. */
export class NotifQueue {
  private readonly now: () => number
  private readonly schedule: (fn: () => void, ms: number) => unknown
  private readonly cancel: (id: unknown) => void
  private readonly onChange?: (snapshot: NotifSnapshot) => void
  private displayMs: number
  private gapMs: number
  private maxQueue: number
  private queue: ChatEvent[] = []
  private history: ChatEvent[] = []
  private currentEvent: ChatEvent | null = null
  private reviewing = false
  private reviewIndex = 0
  private timer: unknown = null
  private timerToken = 0
  private snapshot: SnapshotCore = { state: 'idle', seq: 0, author: '', message: '', platform: '', showUntil: 0, queueLength: 0 }

  constructor(options: NotifQueueOptions = {}) {
    this.now = options.now || Date.now
    this.schedule = options.setTimeout || setTimeout
    this.cancel = options.clearTimeout || ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
    this.onChange = options.onChange
    this.displayMs = Math.max(1_500, Number(options.displayMs) || 4_000)
    this.gapMs = Math.max(300, Number(options.gapMs) || 600)
    this.maxQueue = Math.max(1, Math.floor(Number(options.maxQueue) || 20))
  }

  private emitChange(): void {
    if (!this.onChange) return
    try {
      this.onChange(this.getSnapshot())
    } catch {
      // Never break queue state transitions due to observer errors
    }
  }

  configure(options: Pick<NotifQueueOptions, 'displayMs' | 'gapMs' | 'maxQueue'>): void {
    if (options.displayMs !== undefined) this.displayMs = Math.max(1_500, Number(options.displayMs) || 4_000)
    if (options.gapMs !== undefined) this.gapMs = Math.max(300, Number(options.gapMs) || 600)
    if (options.maxQueue !== undefined) this.maxQueue = Math.max(1, Math.floor(Number(options.maxQueue) || 20))
    while (this.queue.length > this.maxQueue) this.queue.shift()
    this.syncLength()
  }

  push(event: ChatEvent): void {
    if (!event.message.trim()) return
    this.queue.push(event)
    while (this.queue.length > this.maxQueue) this.queue.shift()
    this.syncLength()
    if (this.snapshot.state === 'idle' && this.timer === null) {
      this.showNext()
    } else {
      this.emitChange()
    }
  }

  removeMessages(criteria: ChatModerateDeletePayload): boolean {
    if (!criteria || !criteria.platform) return false
    let changed = false

    const prevQueueLen = this.queue.length
    this.queue = this.queue.filter((ev) => !matchesDeleteCriteria(ev, criteria))
    if (this.queue.length !== prevQueueLen) changed = true

    const prevHistoryLen = this.history.length
    const removedBeforeReview = this.reviewing
      ? this.history.slice(0, this.reviewIndex).filter((ev) => matchesDeleteCriteria(ev, criteria)).length
      : 0
    this.history = this.history.filter((ev) => !matchesDeleteCriteria(ev, criteria))
    if (this.history.length !== prevHistoryLen) {
      changed = true
      if (this.reviewing) {
        this.reviewIndex = Math.max(0, Math.min(this.history.length - 1, this.reviewIndex - removedBeforeReview))
      }
    }

    const currentMatches = this.currentEvent && matchesDeleteCriteria(this.currentEvent, criteria)
    if (currentMatches) {
      changed = true
      this.cancelTimer()
      this.currentEvent = null
      this.reviewing = false
      this.reviewIndex = 0
      this.snapshot = {
        state: 'idle',
        seq: 0,
        author: '',
        message: '',
        platform: '',
        showUntil: 0,
        queueLength: this.queue.length,
      }
      if (this.queue.length > 0) {
        this.showNext()
        return true
      }
    }

    this.syncLength()
    if (changed) this.emitChange()
    return changed
  }

  getSnapshot(): NotifSnapshot {
    return {
      ...this.snapshot,
      queueLength: this.queue.length,
      reviewing: this.reviewing,
      reviewIndex: this.reviewing ? this.reviewIndex : -1,
      reviewTotal: this.history.length,
    }
  }

  /**
   * Navigasi review: 'up' = chat yang lebih lama, 'down' = lebih baru (dan keluar
   * review saat melewati chat terakhir, lalu lanjut antrean live), 'latest' = lompat ke chat terbaru.
   */
  step(direction: 'up' | 'down' | 'latest'): NotifSnapshot {
    if (direction === 'latest') {
      const wasReviewing = this.reviewing
      if (!wasReviewing && this.queue.length === 0) return this.getSnapshot()
      this.cancelTimer()
      this.reviewing = false
      if (this.queue.length > 0) {
        const latest = this.queue.pop()!
        for (const skipped of this.queue) {
          this.pushHistory(skipped)
        }
        this.queue = []
        this.showEvent(latest)
        return this.getSnapshot()
      }
      this.snapshot = { ...this.snapshot, state: 'idle', showUntil: 0, queueLength: 0 }
      this.emitChange()
      return this.getSnapshot()
    }
    if (direction === 'down') {
      if (!this.reviewing) {
        if (this.queue.length === 0) return this.getSnapshot()
        this.cancelTimer()
        this.showNext()
        return this.getSnapshot()
      }
      if (this.reviewIndex + 1 >= this.history.length) return this.exitReview()
      return this.showReview(this.reviewIndex + 1)
    }
    if (this.history.length === 0) return this.getSnapshot()
    // Saat live, review dimulai dari chat sebelumnya; saat idle, dari chat terakhir.
    const base = this.reviewing ? this.reviewIndex : (this.snapshot.state === 'showing' ? this.history.length - 1 : this.history.length)
    return this.showReview(Math.max(0, base - 1))
  }

  stop(): void {
    this.cancelTimer()
    this.queue = []
    this.history = []
    this.currentEvent = null
    this.reviewing = false
    this.reviewIndex = 0
    this.snapshot = { ...this.snapshot, state: 'idle', showUntil: 0, queueLength: 0 }
    this.emitChange()
  }

  private cancelTimer(): void {
    this.timerToken++
    if (this.timer !== null) {
      this.cancel(this.timer)
      this.timer = null
    }
  }

  private pushHistory(event: ChatEvent): void {
    this.history.push(event)
    while (this.history.length > HISTORY_LIMIT) this.history.shift()
  }

  private syncLength(): void { this.snapshot.queueLength = this.queue.length }

  private buildSnapshotCore(event: ChatEvent, showUntil: number): SnapshotCore {
    return {
      state: 'showing',
      seq: event.seq,
      author: event.author,
      ...(event.authorId ? { authorId: event.authorId } : {}),
      ...(event.authorColor ? { authorColor: event.authorColor } : {}),
      message: event.message,
      platform: event.platform,
      avatar: event.avatar || '',
      badges: event.badges || [],
      ...(event.runs && event.runs.length > 0 ? { runs: event.runs } : {}),
      ...(event.kind ? { kind: event.kind } : {}),
      ...(event.highlight ? { highlight: event.highlight } : {}),
      showUntil,
      queueLength: this.queue.length,
    }
  }

  private showEvent(event: ChatEvent): void {
    this.currentEvent = event
    this.pushHistory(event)
    this.syncLength()
    const showUntil = this.now() + this.displayMs
    this.snapshot = this.buildSnapshotCore(event, showUntil)
    this.emitChange()

    const token = ++this.timerToken
    this.timer = this.schedule(() => {
      if (token !== this.timerToken) return
      this.snapshot = { ...this.snapshot, state: 'idle', showUntil: 0, queueLength: this.queue.length }
      this.emitChange()
      this.timer = this.schedule(() => {
        if (token !== this.timerToken) return
        this.timer = null
        this.showNext()
      }, this.gapMs)
    }, this.displayMs)
  }

  private showNext(): void {
    const event = this.queue.shift()
    this.syncLength()
    if (!event) return
    this.showEvent(event)
  }

  /** Tampilkan satu chat dari history tanpa auto-advance; timer yang jalan dibatalkan. */
  private showReview(index: number): NotifSnapshot {
    const event = this.history[index]
    if (!event) return this.getSnapshot()
    if (!this.reviewing) {
      this.cancelTimer()
      this.reviewing = true
    }
    this.currentEvent = event
    this.reviewIndex = index
    this.snapshot = this.buildSnapshotCore(event, 0)
    this.emitChange()
    return this.getSnapshot()
  }

  private exitReview(): NotifSnapshot {
    this.reviewing = false
    if (this.queue.length > 0) this.showNext()
    else {
      this.snapshot = { ...this.snapshot, state: 'idle', showUntil: 0 }
      this.emitChange()
    }
    return this.getSnapshot()
  }
}
