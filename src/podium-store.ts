import { writeFileAtomic } from './scene-store'
import {
  createIdlePodiumState,
  normalizePodiumState,
  type PodiumGameState,
  type PodiumHistoryRace,
} from './podium-game'

export interface PodiumHistoryData {
  races: PodiumHistoryRace[]
}

export interface PodiumStoreOptions {
  statePath?: string
  historyPath?: string
}

export class PodiumStore {
  private readonly statePath: string
  private readonly historyPath: string
  private stateQueue: Promise<void> = Promise.resolve()
  private historyQueue: Promise<void> = Promise.resolve()
  private historyCache: PodiumHistoryData | null = null

  constructor(options: PodiumStoreOptions = {}) {
    this.statePath = options.statePath || 'podium-state.json'
    this.historyPath = options.historyPath || 'podium-history.json'
  }

  private enqueueState<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.stateQueue.then(fn, fn)
    this.stateQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private enqueueHistory<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.historyQueue.then(fn, fn)
    this.historyQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  loadState(): Promise<PodiumGameState> {
    return this.enqueueState(async () => {
      try {
        const file = Bun.file(this.statePath)
        if (!(await file.exists())) return createIdlePodiumState()
        const raw = JSON.parse(await file.text())
        return normalizePodiumState(raw)
      } catch {
        return createIdlePodiumState()
      }
    })
  }

  saveState(state: PodiumGameState): Promise<void> {
    const snapshot = JSON.stringify(state, null, 2)
    return this.enqueueState(async () => {
      await writeFileAtomic(this.statePath, snapshot)
    })
  }

  private async readHistoryFile(): Promise<PodiumHistoryData> {
    if (this.historyCache) return this.historyCache
    try {
      const file = Bun.file(this.historyPath)
      if (!(await file.exists())) {
        this.historyCache = { races: [] }
        return this.historyCache
      }
      const raw = JSON.parse(await file.text()) as { races?: unknown }
      const races = Array.isArray(raw?.races) ? (raw.races as PodiumHistoryRace[]) : []
      this.historyCache = { races }
      return this.historyCache
    } catch {
      this.historyCache = { races: [] }
      return this.historyCache
    }
  }

  loadHistory(): Promise<PodiumHistoryData> {
    return this.enqueueHistory(async () => {
      const data = await this.readHistoryFile()
      return { races: data.races.map((r) => ({ ...r })) }
    })
  }

  upsertHistoryRace(entry: PodiumHistoryRace): Promise<PodiumHistoryData> {
    return this.enqueueHistory(async () => {
      const current = await this.readHistoryFile()
      const nextRaces = [...current.races]
      const idx = nextRaces.findIndex((r) => r.raceId === entry.raceId)
      if (idx >= 0) {
        nextRaces[idx] = entry
      } else {
        nextRaces.push(entry)
      }
      const updated: PodiumHistoryData = { races: nextRaces }
      this.historyCache = updated
      await writeFileAtomic(this.historyPath, JSON.stringify(updated, null, 2))
      return { races: updated.races.map((r) => ({ ...r })) }
    })
  }

  async flush(): Promise<void> {
    await Promise.all([this.stateQueue, this.historyQueue])
  }
}
