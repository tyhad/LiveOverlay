import { Elysia, t } from 'elysia'
import type { ChatEvent } from './chat-types'
import type { ControlStateStore } from './control-state'
import {
  buildDriverAliasIndex,
  clearPodiumOverlay,
  createIdlePodiumState,
  formatPodiumOverlay,
  formatWibTime,
  ingestPodiumChat,
  lockPodiumSession,
  openPodiumSession,
  resetPodiumSession,
  resolvePodiumSession,
  type OpenPodiumInput,
  type PodiumDriverInfo,
  type PodiumGameState,
  type PodiumMutationSource,
  type PodiumOverlayState,
  type PodiumPhase,
  type PodiumRaceMeta,
  type PodiumScoredParticipant,
} from './podium-game'
import type { PodiumHistoryData, PodiumStore } from './podium-store'
import { logError, logInfo } from './error-log'

export const PODIUM_TEXT_GROUP = 'TEBAK PODIUM'
export const PODIUM_EVENT_STATE_GROUP = 'PODIUM_STATE'
export const DEFAULT_LOCK_BANNER_MS = 10_000
export const DEFAULT_OPEN_DEBOUNCE_MS = 2_000

export interface PodiumSnapshot {
  phase: PodiumPhase
  raceMeta: PodiumRaceMeta | null
  count: number
  drivers: PodiumDriverInfo[]
  actualPodium: [string, string, string] | null
  openedAt: number | null
  lockedAt: number | null
  resolvedAt: number | null
  overlayVisible: boolean
  manualOverrideFlags: { locked: boolean; resolved: boolean; reset: boolean }
  winner: PodiumScoredParticipant | null
  runnerUps: PodiumScoredParticipant[]
  winnerChatHistory: {
    current: { rawMessage: string; picks: [string, string, string]; ts: number; tsWib: string }
    revisions: Array<{ picks: [string, string, string]; rawMessage: string; ts: number; seq: number; tsWib: string }>
  } | null
  config: { lockBannerMs: number }
}

export interface PodiumServiceOptions {
  store: PodiumStore
  controlStateStore: ControlStateStore
  getRosterDrivers?: () => PodiumDriverInfo[]
  now?: () => number
  lockBannerMs?: number
  openDebounceMs?: number
}

export class PodiumService {
  private readonly store: PodiumStore
  private readonly controlStateStore: ControlStateStore
  private readonly getRosterDrivers: () => PodiumDriverInfo[]
  private readonly now: () => number
  private readonly lockBannerMs: number
  private readonly openDebounceMs: number

  private state: PodiumGameState = createIdlePodiumState()
  private aliasIndex = buildDriverAliasIndex()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private lockHideTimer: ReturnType<typeof setTimeout> | null = null
  private lastOverlayText: string | null = null
  private lastOverlayEventState: PodiumOverlayState | null = null

  constructor(options: PodiumServiceOptions) {
    this.store = options.store
    this.controlStateStore = options.controlStateStore
    this.getRosterDrivers = options.getRosterDrivers ?? (() => [])
    this.now = options.now ?? Date.now
    this.lockBannerMs = Math.max(0, options.lockBannerMs ?? DEFAULT_LOCK_BANNER_MS)
    this.openDebounceMs = Math.max(0, options.openDebounceMs ?? DEFAULT_OPEN_DEBOUNCE_MS)
  }

  private refreshAliasIndex(extra: PodiumDriverInfo[] = [], preloadedRoster?: PodiumDriverInfo[]): void {
    const roster = preloadedRoster ?? this.getRosterDrivers()
    this.aliasIndex = buildDriverAliasIndex([...roster, ...this.state.drivers, ...extra])
  }

  private clearLockTimer(): void {
    if (this.lockHideTimer !== null) {
      clearTimeout(this.lockHideTimer)
      this.lockHideTimer = null
    }
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  private async syncOverlayControl(): Promise<void> {
    const { text, eventState } = formatPodiumOverlay(this.state, this.aliasIndex)
    const textChanged = text !== this.lastOverlayText
    const eventChanged = eventState !== this.lastOverlayEventState
    if (!textChanged && !eventChanged) return

    if (typeof (this.controlStateStore as any).setTextAndEventState === 'function') {
      await this.controlStateStore.setTextAndEventState({
        ...(textChanged ? { textGroup: PODIUM_TEXT_GROUP, textValue: text } : {}),
        ...(eventChanged ? { eventGroup: PODIUM_EVENT_STATE_GROUP, eventValue: eventState } : {}),
      })
    } else {
      const tasks: Promise<unknown>[] = []
      if (textChanged) tasks.push(this.controlStateStore.setControlText(PODIUM_TEXT_GROUP, text))
      if (eventChanged) tasks.push(this.controlStateStore.setEventState(PODIUM_EVENT_STATE_GROUP, eventState))
      await Promise.all(tasks)
    }
    if (textChanged) this.lastOverlayText = text
    if (eventChanged) this.lastOverlayEventState = eventState
  }

  private scheduleLockHide(customDelayMs?: number): void {
    this.clearLockTimer()
    const delay = customDelayMs !== undefined ? Math.max(0, customDelayMs) : this.lockBannerMs
    this.lockHideTimer = setTimeout(() => {
      this.lockHideTimer = null
      if (this.state.phase !== 'LOCKED' || !this.state.overlayVisible) return
      const res = clearPodiumOverlay(this.state)
      if (!res.changed) return
      this.state = res.state
      void this.syncOverlayControl().catch((err) => logError('podium.lockHide.sync', err))
      void this.store.saveState(this.state).catch((err) => logError('podium.lockHide.save', err))
    }, delay)
  }

  private scheduleOpenSyncAndSave(): void {
    if (this.debounceTimer !== null) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.syncOverlayControl().catch((err) => logError('podium.debounce.sync', err))
      void this.store.saveState(this.state).catch((err) => logError('podium.debounce.save', err))
    }, this.openDebounceMs)
  }

  async init(): Promise<void> {
    this.state = await this.store.loadState()
    this.refreshAliasIndex()
    if (this.state.phase === 'LOCKED' && this.state.overlayVisible) {
      const elapsed = this.state.lockedAt !== null ? Math.max(0, this.now() - this.state.lockedAt) : this.lockBannerMs
      if (elapsed >= this.lockBannerMs) {
        this.state = clearPodiumOverlay(this.state).state
        await this.store.saveState(this.state)
      } else {
        this.scheduleLockHide(this.lockBannerMs - elapsed)
      }
    }
    await this.syncOverlayControl()
  }

  getSnapshot(): PodiumSnapshot {
    const w = this.state.winner
    return {
      phase: this.state.phase,
      raceMeta: this.state.raceMeta ? { ...this.state.raceMeta } : null,
      count: Object.keys(this.state.participants).length,
      drivers: this.aliasIndex.drivers,
      actualPodium: this.state.actualPodium ? [...this.state.actualPodium] as [string, string, string] : null,
      openedAt: this.state.openedAt,
      lockedAt: this.state.lockedAt,
      resolvedAt: this.state.resolvedAt,
      overlayVisible: this.state.overlayVisible,
      manualOverrideFlags: { ...this.state.manualOverrideFlags },
      winner: w,
      runnerUps: this.state.runnerUps,
      winnerChatHistory: w
        ? {
            current: {
              rawMessage: w.rawMessage,
              picks: [...w.picks] as [string, string, string],
              ts: w.ts,
              tsWib: formatWibTime(w.ts),
            },
            revisions: w.revisions.map((r) => ({
              ...r,
              picks: [...r.picks] as [string, string, string],
              tsWib: formatWibTime(r.ts),
            })),
          }
        : null,
      config: { lockBannerMs: this.lockBannerMs },
    }
  }

  getHistory(): Promise<PodiumHistoryData> {
    return this.store.loadHistory()
  }

  async open(input: OpenPodiumInput = {}): Promise<{
    ok: true
    changed: boolean
    ignored?: 'manual_override'
    state: PodiumSnapshot
  }> {
    this.clearDebounceTimer()
    this.clearLockTimer()
    const phaseBefore = this.state.phase
    const roster = this.getRosterDrivers()
    const res = openPodiumSession(this.state, input, this.now(), roster)
    if (res.changed) {
      this.state = res.state
      this.refreshAliasIndex(input.drivers || [], roster)
      await Promise.all([this.store.saveState(this.state), this.syncOverlayControl()])
    }
    logInfo('podium', 'OPEN', {
      source: input.source || 'manual',
      raceId: input.raceId || this.state.raceMeta?.raceId || null,
      phaseBefore,
      phaseAfter: this.state.phase,
      changed: res.changed,
      ...(res.ignored ? { ignored: res.ignored } : {}),
      count: Object.keys(this.state.participants).length,
    })
    return {
      ok: true,
      changed: res.changed,
      ...(res.ignored ? { ignored: res.ignored } : {}),
      state: this.getSnapshot(),
    }
  }

  async lock(input: { raceId?: string; source?: PodiumMutationSource } = {}): Promise<{
    ok: true
    changed: boolean
    state: PodiumSnapshot
  }> {
    this.clearDebounceTimer()
    const phaseBefore = this.state.phase
    const res = lockPodiumSession(this.state, input, this.now())
    if (res.changed) {
      this.state = res.state
      this.scheduleLockHide()
      await Promise.all([this.store.saveState(this.state), this.syncOverlayControl()])
    }
    logInfo('podium', 'LOCK', {
      source: input.source || 'manual',
      raceId: input.raceId || this.state.raceMeta?.raceId || null,
      phaseBefore,
      phaseAfter: this.state.phase,
      changed: res.changed,
      count: Object.keys(this.state.participants).length,
    })
    return { ok: true, changed: res.changed, state: this.getSnapshot() }
  }

  async resolve(input: { actual: string[]; raceId?: string; source?: PodiumMutationSource }): Promise<{
    ok: boolean
    changed?: boolean
    ignored?: 'manual_override'
    status?: number
    message?: string
    state?: PodiumSnapshot
  }> {
    this.clearDebounceTimer()
    this.clearLockTimer()
    const phaseBefore = this.state.phase
    const res = resolvePodiumSession(this.state, input, this.now(), this.aliasIndex)
    if (!res.ok) {
      logInfo('podium', 'RESOLVE_INVALID', {
        source: input.source || 'manual',
        raceId: input.raceId || this.state.raceMeta?.raceId || null,
        phaseBefore,
        message: res.error || 'Input hasil podium tidak valid',
      })
      return { ok: false, status: 400, message: res.error || 'Input hasil podium tidak valid' }
    }
    if (res.changed) {
      this.state = res.state
      await Promise.all([
        this.store.saveState(this.state),
        res.historyEntry ? this.store.upsertHistoryRace(res.historyEntry) : Promise.resolve(),
        this.syncOverlayControl(),
      ])
    }
    logInfo('podium', 'RESOLVE', {
      source: input.source || 'manual',
      raceId: input.raceId || this.state.raceMeta?.raceId || null,
      phaseBefore,
      phaseAfter: this.state.phase,
      changed: res.changed,
      ...(res.ignored ? { ignored: res.ignored } : {}),
      count: Object.keys(this.state.participants).length,
    })
    return {
      ok: true,
      changed: res.changed,
      ...(res.ignored ? { ignored: res.ignored } : {}),
      state: this.getSnapshot(),
    }
  }

  async clear(): Promise<{ ok: true; changed: boolean; state: PodiumSnapshot }> {
    this.clearDebounceTimer()
    this.clearLockTimer()
    const phaseBefore = this.state.phase
    const res = clearPodiumOverlay(this.state)
    if (res.changed) {
      this.state = res.state
      await Promise.all([this.store.saveState(this.state), this.syncOverlayControl()])
    }
    logInfo('podium', 'CLEAR', {
      phaseBefore,
      phaseAfter: this.state.phase,
      changed: res.changed,
    })
    return { ok: true, changed: res.changed, state: this.getSnapshot() }
  }

  async reset(): Promise<{ ok: true; changed: boolean; state: PodiumSnapshot }> {
    this.clearDebounceTimer()
    this.clearLockTimer()
    const phaseBefore = this.state.phase
    const res = resetPodiumSession(this.state)
    this.state = res.state
    this.refreshAliasIndex()
    await Promise.all([this.store.saveState(this.state), this.syncOverlayControl()])
    logInfo('podium', 'RESET', {
      phaseBefore,
      phaseAfter: this.state.phase,
      changed: res.changed,
    })
    return { ok: true, changed: res.changed, state: this.getSnapshot() }
  }

  ingestChat(event: ChatEvent): boolean {
    const res = ingestPodiumChat(this.state, event, this.aliasIndex)
    if (!res.changed) return false
    this.state = res.state
    this.scheduleOpenSyncAndSave()
    return true
  }

  async flush(): Promise<void> {
    if (this.debounceTimer !== null) {
      this.clearDebounceTimer()
      await Promise.all([this.store.saveState(this.state), this.syncOverlayControl()])
    }
    await this.store.flush()
  }

  dispose(): void {
    this.clearDebounceTimer()
    this.clearLockTimer()
  }
}

export function createPodiumPlugin(service: PodiumService) {
  return new Elysia({ name: 'podium-routes' })
    .get('/api/podium/state', () => service.getSnapshot())
    .get('/api/podium/history', () => service.getHistory())
    .post(
      '/api/podium/open',
      async ({ body }) => {
        const b = (body || {}) as OpenPodiumInput
        return await service.open({
          raceId: b.raceId,
          season: b.season,
          round: b.round,
          sessionName: b.sessionName,
          kind: b.kind,
          drivers: b.drivers,
          source: b.source === 'auto' ? 'auto' : 'manual',
        })
      },
      {
        body: t.Optional(
          t.Object({
            raceId: t.Optional(t.String()),
            season: t.Optional(t.Nullable(t.Numeric())),
            round: t.Optional(t.Nullable(t.Numeric())),
            sessionName: t.Optional(t.Nullable(t.String())),
            kind: t.Optional(t.Nullable(t.Union([t.Literal('race'), t.Literal('sprint')]))),
            drivers: t.Optional(t.Array(t.Any())),
            source: t.Optional(t.Union([t.Literal('auto'), t.Literal('manual')])),
          }),
        ),
      },
    )
    .post(
      '/api/podium/lock',
      async ({ body }) => {
        const b = (body || {}) as { raceId?: string; source?: PodiumMutationSource }
        return await service.lock({
          raceId: b.raceId,
          source: b.source === 'auto' ? 'auto' : 'manual',
        })
      },
      {
        body: t.Optional(
          t.Object({
            raceId: t.Optional(t.String()),
            source: t.Optional(t.Union([t.Literal('auto'), t.Literal('manual')])),
          }),
        ),
      },
    )
    .post(
      '/api/podium/resolve',
      async ({ body, set }) => {
        const b = body as { actual: string[]; raceId?: string; source?: PodiumMutationSource }
        const result = await service.resolve({
          actual: b.actual,
          raceId: b.raceId,
          source: b.source === 'auto' ? 'auto' : 'manual',
        })
        if (!result.ok) {
          set.status = result.status || 400
          return { ok: false, message: result.message }
        }
        return result
      },
      {
        body: t.Object({
          actual: t.Array(t.String()),
          raceId: t.Optional(t.String()),
          source: t.Optional(t.Union([t.Literal('auto'), t.Literal('manual')])),
        }),
      },
    )
    .post('/api/podium/clear', async () => service.clear())
    .post('/api/podium/reset', async () => service.reset())
}
