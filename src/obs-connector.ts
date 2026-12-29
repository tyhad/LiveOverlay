import { createHash } from 'node:crypto'
import type { ControlStateStore } from './control-state'
import { logError, logInfo } from './error-log'
import { DEFAULT_OBS_CONFIG, type ObsConfig } from './obs-config'

export type ObsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface ObsStatus {
  enabled: boolean
  state: ObsConnectionState
  currentScene: string | null
  scenes: string[]
  lastError: string | null
  lastConnectedAt: string | null
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener?(type: string, listener: (event: any) => void): void
}

export interface ObsConnectorOptions {
  wsFactory?: (url: string) => WebSocketLike
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
  onProgramSceneChanged?: (sceneName: string) => Promise<void> | void
  onStatusChange?: (status: ObsStatus) => void
}

export interface ObsEventStateSyncTransition {
  group: string
  prevValue: string
  nextValue: string
}

const OBS_WS_RPC_VERSION = 1
// General (1 << 0) | Scenes (1 << 2)
const OBS_EVENT_SUBSCRIPTIONS = (1 << 0) | (1 << 2)
const ECHO_TTL_MS = 2_500
const REQUEST_TIMEOUT_MS = 5_000
const RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000]
const NON_RETRYABLE_CLOSE_CODES = new Map<number, string>([
  [4006, 'Versi OBS WebSocket tidak didukung (butuh v5 / OBS 28+)'],
  [4009, 'Autentikasi OBS gagal — periksa password WebSocket'],
])

/** Computes OBS WebSocket v5 authentication token using SHA-256 base64. */
export function computeObsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash('sha256').update(password + salt).digest('base64')
  return createHash('sha256').update(secret + challenge).digest('base64')
}

function buildObsWsUrl(config: ObsConfig): string {
  const host = config.host.includes(':') && !config.host.startsWith('[')
    ? `[${config.host}]`
    : config.host
  return `ws://${host}:${config.port}`
}

function parseSceneList(rawScenes: unknown): string[] {
  if (!Array.isArray(rawScenes)) return []
  const withIndex = rawScenes
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null
      const obj = item as { sceneName?: unknown; sceneIndex?: unknown }
      const sceneName = typeof obj.sceneName === 'string' ? obj.sceneName.trim() : ''
      if (!sceneName) return null
      const sceneIndex = Number.isFinite(obj.sceneIndex) ? Number(obj.sceneIndex) : idx
      return { sceneName, sceneIndex }
    })
    .filter((entry): entry is { sceneName: string; sceneIndex: number } => entry !== null)

  // Sort descending by sceneIndex so top-to-bottom matches OBS UI order.
  withIndex.sort((a, b) => b.sceneIndex - a.sceneIndex)
  const seen = new Set<string>()
  const names: string[] = []
  for (const item of withIndex) {
    if (seen.has(item.sceneName)) continue
    seen.add(item.sceneName)
    names.push(item.sceneName)
  }
  return names
}

/** Updates all Event State groups that map an option to the given OBS Program Scene. */
export async function syncEventStatesFromObsScene(
  store: ControlStateStore,
  sceneName: string,
): Promise<ObsEventStateSyncTransition[]> {
  if (!sceneName) return []
  const state = await store.read()
  const transitions: ObsEventStateSyncTransition[] = []

  for (const [group, es] of Object.entries(state.eventStates)) {
    if (!es?.obsScenes) continue
    const matches = es.options.filter((opt) => es.obsScenes?.[opt] === sceneName)
    if (matches.length === 0 || matches.includes(es.value)) continue
    const target = matches[0]
    if (!target) continue
    const prevValue = es.value
    await store.setEventState(group, target, { source: 'obs' })
    transitions.push({ group, prevValue, nextValue: target })
  }

  return transitions
}

interface PendingRequest {
  resolve: (data: any) => void
  reject: (err: Error) => void
  timer: unknown
}

export class ObsConnector {
  private readonly wsFactory: (url: string) => WebSocketLike
  private readonly now: () => number
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown
  private readonly cancelTimeout: (id: unknown) => void
  private readonly onProgramSceneChanged?: (sceneName: string) => Promise<void> | void
  private readonly onStatusChange?: (status: ObsStatus) => void

  private config: ObsConfig = { ...DEFAULT_OBS_CONFIG }
  private configSig = ''
  private ws: WebSocketLike | null = null
  private generation = 0
  private state: ObsConnectionState = 'disconnected'
  private currentScene: string | null = null
  private scenes: string[] = []
  private lastError: string | null = null
  private lastConnectedAt: string | null = null
  private reconnectAttempt = 0
  private reconnectTimer: unknown = null
  private requestCounter = 1
  private sceneEventSeq = 0
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingEchoes = new Map<string, number>()

  constructor(options: ObsConnectorOptions = {}) {
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike)
    this.now = options.now ?? (() => Date.now())
    this.scheduleTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this.cancelTimeout = options.clearTimeout ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
    this.onProgramSceneChanged = options.onProgramSceneChanged
    this.onStatusChange = options.onStatusChange
  }

  getStatus(): ObsStatus {
    return {
      enabled: this.config.enabled,
      state: this.state,
      currentScene: this.currentScene,
      scenes: [...this.scenes],
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus())
  }

  private buildConfigSig(cfg: ObsConfig): string {
    return JSON.stringify({
      enabled: cfg.enabled,
      host: cfg.host,
      port: cfg.port,
      password: cfg.password,
    })
  }

  applyConfig(config: ObsConfig): void {
    const nextSig = this.buildConfigSig(config)
    const sameConfig = nextSig === this.configSig
    this.config = { ...config }
    this.configSig = nextSig

    if (!config.enabled) {
      this.stop()
      return
    }

    if (sameConfig && (this.state === 'connected' || this.state === 'connecting')) {
      return
    }

    this.reconnectAttempt = 0
    this.connect()
  }

  reconnect(): void {
    if (!this.config.enabled) {
      this.stop()
      return
    }
    this.reconnectAttempt = 0
    this.connect()
  }

  stop(): void {
    this.generation++
    this.clearReconnectTimer()
    this.rejectPendingRequests('OBS WebSocket stopped')
    this.pendingEchoes.clear()
    const socket = this.ws
    this.ws = null
    if (socket) {
      try { socket.close(1000, 'Stopped') } catch {}
    }
    this.state = 'disconnected'
    this.currentScene = null
    this.lastError = null
    this.emitStatus()
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.cancelTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectPendingRequests(reason: string): void {
    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id)
      this.cancelTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
  }

  private pruneEchoes(): void {
    const now = this.now()
    for (const [name, expiresAt] of this.pendingEchoes.entries()) {
      if (expiresAt <= now) this.pendingEchoes.delete(name)
    }
  }

  private connect(): void {
    this.generation++
    const gen = this.generation
    this.clearReconnectTimer()
    this.rejectPendingRequests('OBS WebSocket reconnecting')

    const prev = this.ws
    this.ws = null
    if (prev) {
      try { prev.close(1000, 'Reconnecting') } catch {}
    }

    this.state = 'connecting'
    this.lastError = null
    this.emitStatus()

    let socket: WebSocketLike
    try {
      socket = this.wsFactory(buildObsWsUrl(this.config))
    } catch (err) {
      this.state = 'disconnected'
      this.lastError = err instanceof Error ? err.message : 'Gagal membuka koneksi OBS WebSocket'
      this.emitStatus()
      this.scheduleReconnect(gen)
      return
    }

    this.ws = socket

    socket.addEventListener('message', (event: any) => {
      if (gen !== this.generation) return
      const raw = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
      this.handleMessage(gen, raw)
    })

    socket.addEventListener('error', () => {
      if (gen !== this.generation) return
      // Wait for close event for final state & reconnect scheduling.
    })

    socket.addEventListener('close', (event: any) => {
      if (gen !== this.generation) return
      this.ws = null
      this.rejectPendingRequests('OBS WebSocket closed')
      this.currentScene = null

      const code = Number(event?.code || 0)
      const fatalMsg = NON_RETRYABLE_CLOSE_CODES.get(code)
      if (fatalMsg) {
        this.state = 'error'
        this.lastError = fatalMsg
        logInfo('obs', 'AUTH_OR_RPC_ERROR', { code, reason: fatalMsg })
        this.emitStatus()
        return
      }

      if (!this.config.enabled) {
        this.state = 'disconnected'
        this.lastError = null
        this.emitStatus()
        return
      }

      this.state = 'disconnected'
      this.lastError = 'OBS belum aktif atau koneksi terputus — mencoba konek ulang…'
      this.emitStatus()
      this.scheduleReconnect(gen)
    })
  }

  private scheduleReconnect(gen: number): void {
    if (!this.config.enabled || gen !== this.generation) return
    this.clearReconnectTimer()
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)] ?? 30_000
    this.reconnectAttempt++
    this.reconnectTimer = this.scheduleTimeout(() => {
      this.reconnectTimer = null
      if (!this.config.enabled || gen !== this.generation) return
      this.connect()
    }, delay)
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false
    try {
      this.ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private handleMessage(gen: number, raw: string): void {
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    const op = Number(msg?.op)
    const d = msg?.d

    // Hello
    if (op === 0) {
      const identifyData: Record<string, unknown> = {
        rpcVersion: OBS_WS_RPC_VERSION,
        eventSubscriptions: OBS_EVENT_SUBSCRIPTIONS,
      }
      if (d?.authentication?.challenge && d?.authentication?.salt) {
        identifyData.authentication = computeObsAuth(
          this.config.password,
          String(d.authentication.salt),
          String(d.authentication.challenge),
        )
      }
      this.sendJson({ op: 1, d: identifyData })
      return
    }

    // Identified
    if (op === 2) {
      this.state = 'connected'
      this.lastError = null
      this.lastConnectedAt = new Date(this.now()).toISOString()
      this.reconnectAttempt = 0
      logInfo('obs', 'CONNECTED', { host: this.config.host, port: this.config.port })
      this.emitStatus()
      void this.refreshSceneList().catch((err) => {
        if (gen === this.generation) logError('obs.refreshSceneList', err)
      })
      return
    }

    // Event
    if (op === 5) {
      this.handleEvent(String(d?.eventType || ''), d?.eventData)
      return
    }

    // RequestResponse
    if (op === 7) {
      const requestId = String(d?.requestId || '')
      const pending = this.pendingRequests.get(requestId)
      if (!pending) return
      this.pendingRequests.delete(requestId)
      this.cancelTimeout(pending.timer)
      if (d?.requestStatus?.result === true) {
        pending.resolve(d.responseData)
      } else {
        const comment = d?.requestStatus?.comment ? String(d.requestStatus.comment) : `OBS request failed (${d?.requestStatus?.code ?? 'unknown'})`
        pending.reject(new Error(comment))
      }
    }
  }

  private handleEvent(eventType: string, eventData: any): void {
    if (eventType === 'CurrentProgramSceneChanged') {
      const sceneName = typeof eventData?.sceneName === 'string' ? eventData.sceneName : ''
      this.sceneEventSeq++
      this.currentScene = sceneName || null
      this.pruneEchoes()
      if (sceneName && this.pendingEchoes.has(sceneName)) {
        this.pendingEchoes.delete(sceneName)
        this.emitStatus()
        return
      }
      this.emitStatus()
      if (sceneName && this.onProgramSceneChanged) {
        Promise.resolve(this.onProgramSceneChanged(sceneName)).catch((err) => {
          logError('obs.onProgramSceneChanged', err, { sceneName })
        })
      }
      return
    }

    if (eventType === 'SceneListChanged') {
      this.scenes = parseSceneList(eventData?.scenes)
      this.emitStatus()
      return
    }

    if (eventType === 'SceneCreated' && eventData?.isGroup) return

    if (eventType === 'SceneCreated' || eventType === 'SceneRemoved' || eventType === 'SceneNameChanged') {
      if (eventType === 'SceneNameChanged' && typeof eventData?.oldSceneName === 'string' && typeof eventData?.sceneName === 'string') {
        if (this.currentScene === eventData.oldSceneName) {
          this.currentScene = eventData.sceneName
        }
      }
      void this.refreshSceneList().catch((err) => logError('obs.refreshSceneList', err))
      return
    }

    if (eventType === 'ExitStarted') {
      logInfo('obs', 'EXIT_STARTED')
    }
  }

  private request<T = any>(requestType: string, requestData?: Record<string, unknown>): Promise<T> {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('OBS WebSocket is not connected'))
    }
    const requestId = `req-${this.requestCounter++}`
    return new Promise<T>((resolve, reject) => {
      const timer = this.scheduleTimeout(() => {
        if (!this.pendingRequests.has(requestId)) return
        this.pendingRequests.delete(requestId)
        reject(new Error(`OBS request timeout: ${requestType}`))
      }, REQUEST_TIMEOUT_MS)
      this.pendingRequests.set(requestId, { resolve, reject, timer })
      const ok = this.sendJson({
        op: 6,
        d: {
          requestType,
          requestId,
          ...(requestData ? { requestData } : {}),
        },
      })
      if (!ok) {
        this.pendingRequests.delete(requestId)
        this.cancelTimeout(timer)
        reject(new Error('Failed to send OBS WebSocket request'))
      }
    })
  }

  async refreshSceneList(): Promise<void> {
    const data = await this.request<{ currentProgramSceneName?: string; scenes?: unknown[] }>('GetSceneList')
    this.scenes = parseSceneList(data?.scenes)
    this.currentScene = typeof data?.currentProgramSceneName === 'string' && data.currentProgramSceneName
      ? data.currentProgramSceneName
      : this.currentScene
    this.emitStatus()
  }

  async setCurrentProgramScene(sceneName: string): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
    const target = sceneName.trim()
    if (!target || this.state !== 'connected') {
      return { ok: false, skipped: true }
    }
    if (this.currentScene === target) {
      return { ok: true, skipped: true }
    }
    this.pruneEchoes()
    this.pendingEchoes.set(target, this.now() + ECHO_TTL_MS)
    const seqBefore = this.sceneEventSeq
    try {
      await this.request('SetCurrentProgramScene', { sceneName: target })
      if (this.sceneEventSeq === seqBefore) {
        this.currentScene = target
      }
      if (this.lastError && this.state === 'connected') this.lastError = null
      this.emitStatus()
      return { ok: true }
    } catch (err) {
      this.pendingEchoes.delete(target)
      const message = err instanceof Error ? err.message : 'Gagal mengubah scene OBS'
      this.lastError = message
      logError('obs.setCurrentProgramScene', err, { sceneName: target })
      this.emitStatus()
      return { ok: false, error: message }
    }
  }
}
