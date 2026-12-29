export interface CounterState {
  value: number
  step: number
}

export interface EventStateState {
  value: string
  options: string[]
  colors?: Record<string, string>
  obsScenes?: Record<string, string>
}

export type EventStateChangeSource = 'api' | 'control' | 'obs' | 'internal'

export interface EventStateChangeEvent {
  group: string
  prevValue: string
  value: string
  obsScene: string
  changed: boolean
  source: EventStateChangeSource
  forceObs: boolean
}

export interface SetEventStateOptions {
  source?: EventStateChangeSource
  forceObs?: boolean
}

export interface TimerState {
  mode: 'countdown' | 'countup'
  durationMs: number
  startedAtMs: number | null
  pausedAccumMs: number
  isRunning: boolean
  continueBelowZero: boolean
}

export interface TextState { value: string }

export interface TextOverride { prefix: string; suffix: string }

export const CONTROL_KINDS = ['counter', 'eventState', 'timer', 'text'] as const
export const BUILTIN_PANEL_KEYS = new Set([
  'panel:chatReview',
  'panel:chatArchive',
  'panel:platformConnectors',
  'panel:obs',
  'panel:tebakPodium',
])
const MAX_OVERRIDE_TEXT_LENGTH = 200
const MAX_OBS_SCENE_LENGTH = 200

export interface ControlStateData {
  counters: Record<string, CounterState>
  eventStates: Record<string, EventStateState>
  timers: Record<string, TimerState>
  texts: Record<string, TextState>
  /** key "<jenis>:<nama>" -> true. Hanya key yang ada di sini yang disembunyikan. */
  hiddenControls: Record<string, true>
  /** Override prefix/suffix per grup control, menimpa textBinding.prefix/suffix di semua layer. */
  textOverrides: Record<string, TextOverride>
  /** key panel -> true jika sedang di-minimize di Control Panel. */
  collapsedPanels: Record<string, true>
  /** Urutan tampilan panel di Control Panel. */
  panelOrder: string[]
}

export interface ControlStatePersistence {
  load: () => Promise<unknown>
  save: (state: ControlStateData) => Promise<void>
}

export const RESERVED_CONTROL_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

export function validateControlName(name: string): string | null {
  if (RESERVED_CONTROL_NAMES.has(name)) return 'Nama grup reserved dan tidak boleh digunakan'
  if (name.length > 64) return 'Nama grup maksimal 64 karakter'
  return null
}

/** Key override berbentuk "<jenis>:<nama>", mis. "timer:Timer". */
export function validateControlKey(key: string): string | null {
  const separator = key.indexOf(':')
  if (separator < 0) return 'Format key harus "<jenis>:<nama>"'
  if (!(CONTROL_KINDS as readonly string[]).includes(key.slice(0, separator))) return 'Jenis control tidak dikenal'
  const name = key.slice(separator + 1)
  if (!name) return 'Nama grup wajib diisi'
  return validateControlName(name)
}

/** Key panel di Control Panel: key control ("<jenis>:<nama>") atau panel bawaan ("panel:chatReview" / "panel:chatArchive"). */
export function validatePanelKey(key: string): string | null {
  if (BUILTIN_PANEL_KEYS.has(key)) return null
  return validateControlKey(key)
}

export function getTimerDisplayMs(timer: TimerState, now = Date.now()): number {
  const elapsed = timer.pausedAccumMs + (timer.isRunning && timer.startedAtMs !== null ? now - timer.startedAtMs : 0)
  if (timer.mode !== 'countdown') return elapsed
  const remaining = timer.durationMs - elapsed
  return remaining < 0 && !timer.continueBelowZero ? 0 : remaining
}

export function createEmptyControlState(): ControlStateData {
  return {
    counters: Object.create(null),
    eventStates: Object.create(null),
    timers: Object.create(null),
    texts: Object.create(null),
    hiddenControls: Object.create(null),
    textOverrides: Object.create(null),
    collapsedPanels: Object.create(null),
    panelOrder: [],
  }
}

export function normalizeControlState(data: Partial<ControlStateData> | null | undefined): ControlStateData {
  const state = createEmptyControlState()
  if (data?.counters && typeof data.counters === 'object') {
    for (const [name, raw] of Object.entries(data.counters)) {
      if (!raw || typeof raw !== 'object') continue
      state.counters[name] = {
        value: Number.isFinite((raw as CounterState).value) ? Number((raw as CounterState).value) : 0,
        step: Number.isFinite((raw as CounterState).step) && Number((raw as CounterState).step) !== 0 ? Number((raw as CounterState).step) : 1,
      }
    }
  }
  if (data?.eventStates && typeof data.eventStates === 'object') {
    for (const [group, raw] of Object.entries(data.eventStates)) {
      if (!raw || typeof raw !== 'object') continue
      const options = Array.isArray((raw as EventStateState).options)
        ? (raw as EventStateState).options.filter((opt) => typeof opt === 'string' && opt.length > 0)
        : []
      const colors: Record<string, string> = Object.create(null)
      const rawColors = (raw as EventStateState).colors
      if (rawColors && typeof rawColors === 'object') {
        for (const [option, color] of Object.entries(rawColors)) {
          if (!RESERVED_CONTROL_NAMES.has(option) && typeof color === 'string' && color.trim()) colors[option] = color.trim()
        }
      }
      const obsScenes: Record<string, string> = Object.create(null)
      const rawObsScenes = (raw as EventStateState).obsScenes
      if (rawObsScenes && typeof rawObsScenes === 'object') {
        for (const [option, sceneName] of Object.entries(rawObsScenes)) {
          if (!RESERVED_CONTROL_NAMES.has(option) && typeof sceneName === 'string') {
            const clean = sceneName.trim().slice(0, MAX_OBS_SCENE_LENGTH)
            if (clean) obsScenes[option] = clean
          }
        }
      }
      state.eventStates[group] = {
        value: typeof (raw as EventStateState).value === 'string' ? (raw as EventStateState).value : (options[0] || ''),
        options,
        colors,
        obsScenes,
      }
    }
  }
  if (data?.timers && typeof data.timers === 'object') {
    for (const [name, raw] of Object.entries(data.timers)) {
      if (!raw || typeof raw !== 'object') continue
      const timer = raw as Partial<TimerState>
      state.timers[name] = {
        mode: timer.mode === 'countup' ? 'countup' : 'countdown',
        durationMs: Number.isFinite(timer.durationMs) ? Number(timer.durationMs) : 0,
        startedAtMs: Number.isFinite(timer.startedAtMs as number) ? Number(timer.startedAtMs) : null,
        pausedAccumMs: Number.isFinite(timer.pausedAccumMs) ? Number(timer.pausedAccumMs) : 0,
        isRunning: typeof timer.isRunning === 'boolean' ? timer.isRunning : false,
        continueBelowZero: typeof timer.continueBelowZero === 'boolean' ? timer.continueBelowZero : false,
      }
    }
  }
  if (data?.texts && typeof data.texts === 'object') {
    for (const [name, raw] of Object.entries(data.texts)) {
      if (!raw || typeof raw !== 'object') continue
      state.texts[name] = { value: typeof (raw as TextState).value === 'string' ? (raw as TextState).value : '' }
    }
  }
  if (data?.hiddenControls && typeof data.hiddenControls === 'object') {
    for (const [key, hidden] of Object.entries(data.hiddenControls)) {
      if (hidden === true && !RESERVED_CONTROL_NAMES.has(key)) state.hiddenControls[key] = true
    }
  }
  if (data?.textOverrides && typeof data.textOverrides === 'object') {
    for (const [key, raw] of Object.entries(data.textOverrides)) {
      if (!raw || typeof raw !== 'object' || RESERVED_CONTROL_NAMES.has(key)) continue
      const override = raw as Partial<TextOverride>
      state.textOverrides[key] = {
        prefix: typeof override.prefix === 'string' ? override.prefix.slice(0, MAX_OVERRIDE_TEXT_LENGTH) : '',
        suffix: typeof override.suffix === 'string' ? override.suffix.slice(0, MAX_OVERRIDE_TEXT_LENGTH) : '',
      }
    }
  }
  if (data?.collapsedPanels && typeof data.collapsedPanels === 'object') {
    for (const [key, collapsed] of Object.entries(data.collapsedPanels)) {
      if (collapsed === true && !RESERVED_CONTROL_NAMES.has(key) && validatePanelKey(key) === null) {
        state.collapsedPanels[key] = true
      }
    }
  }
  if (Array.isArray(data?.panelOrder)) {
    const seen = new Set<string>()
    for (const key of data.panelOrder) {
      if (typeof key !== 'string' || seen.has(key) || RESERVED_CONTROL_NAMES.has(key) || validatePanelKey(key) !== null) continue
      seen.add(key)
      state.panelOrder.push(key)
    }
  }
  return state
}

export function collectSceneControlGroups(
  scenes: Array<{ elements?: Array<{ textBinding?: any; stateBinding?: any }> }>
): { counters: Set<string>; eventStates: Set<string>; timers: Set<string>; texts: Set<string> } {
  const counters = new Set<string>()
  const eventStates = new Set<string>()
  const timers = new Set<string>()
  const texts = new Set<string>()
  for (const scene of scenes) {
    for (const el of scene?.elements || []) {
      const tb = el?.textBinding
      if (tb?.source === 'counter' && (tb.group || tb.name)) counters.add(String(tb.group || tb.name))
      if (tb?.source === 'eventState' && tb.group) eventStates.add(String(tb.group))
      if (tb?.source === 'timer' && tb.group) timers.add(String(tb.group))
      if (tb?.source === 'text' && tb.group) texts.add(String(tb.group))
      const sb = el?.stateBinding
      if (sb?.source === 'counter' && sb.group) counters.add(String(sb.group))
      if (sb?.source === 'eventState' && sb.group) eventStates.add(String(sb.group))
    }
  }
  return { counters, eventStates, timers, texts }
}

export function extractControlStateSlice(
  state: ControlStateData,
  scenes: Array<{ elements?: Array<{ textBinding?: any; stateBinding?: any }> }>,
  now = Date.now()
): Partial<ControlStateData> {
  const groups = collectSceneControlGroups(scenes)
  const sliceKeys = new Set<string>()
  const counters: Record<string, CounterState> = {}
  const eventStates: Record<string, EventStateState> = {}
  const timers: Record<string, TimerState> = {}
  const texts: Record<string, TextState> = {}

  for (const name of groups.counters) {
    sliceKeys.add(`counter:${name}`)
    if (state.counters[name]) counters[name] = { ...state.counters[name] }
  }
  for (const name of groups.eventStates) {
    sliceKeys.add(`eventState:${name}`)
    const ev = state.eventStates[name]
    if (ev) {
      eventStates[name] = {
        value: ev.value,
        options: [...ev.options],
        colors: ev.colors ? { ...ev.colors } : {},
        obsScenes: ev.obsScenes ? { ...ev.obsScenes } : {},
      }
    }
  }
  for (const name of groups.timers) {
    sliceKeys.add(`timer:${name}`)
    const t = state.timers[name]
    if (t) {
      const pausedAccumMs = t.isRunning && typeof t.startedAtMs === 'number'
        ? t.pausedAccumMs + Math.max(0, now - t.startedAtMs)
        : t.pausedAccumMs
      timers[name] = {
        ...t,
        isRunning: false,
        startedAtMs: null,
        pausedAccumMs,
      }
    }
  }
  for (const name of groups.texts) {
    sliceKeys.add(`text:${name}`)
    if (state.texts[name]) texts[name] = { ...state.texts[name] }
  }

  const hiddenControls: Record<string, true> = {}
  const textOverrides: Record<string, TextOverride> = {}
  const collapsedPanels: Record<string, true> = {}
  for (const key of sliceKeys) {
    if (state.hiddenControls[key]) hiddenControls[key] = true
    if (state.textOverrides[key]) textOverrides[key] = { ...state.textOverrides[key] }
    if (state.collapsedPanels[key]) collapsedPanels[key] = true
  }
  const panelOrder = state.panelOrder.filter((key) => sliceKeys.has(key))

  return {
    counters,
    eventStates,
    timers,
    texts,
    hiddenControls,
    textOverrides,
    collapsedPanels,
    panelOrder,
  }
}

export class ControlStateStore {
  private state: ControlStateData | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly persistence: ControlStatePersistence,
    private readonly now = () => Date.now(),
    private readonly onEventStateChange?: (event: EventStateChangeEvent) => void,
  ) {}

  private async getState(): Promise<ControlStateData> {
    if (this.state) return this.state
    try {
      this.state = normalizeControlState(await this.persistence.load() as Partial<ControlStateData>)
    } catch {
      this.state = createEmptyControlState()
    }
    return this.state
  }

  async read(): Promise<ControlStateData> {
    await this.queue
    return this.getState()
  }

  private mutate(fn: (state: ControlStateData) => void): Promise<ControlStateData> {
    const run = this.queue.then(async () => {
      const state = await this.getState()
      fn(state)
      await this.persistence.save(state)
      return state
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private counter(state: ControlStateData, name: string) {
    return state.counters[name] ??= { value: 0, step: 1 }
  }
  private eventState(state: ControlStateData, group: string) {
    return state.eventStates[group] ??= { value: '', options: [], colors: Object.create(null), obsScenes: Object.create(null) }
  }
  private timer(state: ControlStateData, name: string) {
    return state.timers[name] ??= { mode: 'countdown', durationMs: 0, startedAtMs: null, pausedAccumMs: 0, isRunning: false, continueBelowZero: false }
  }

  async bumpCounter(name: string, direction: 1 | -1) { return this.mutate((state) => { const counter = this.counter(state, name); counter.value += direction * (counter.step || 1) }) }
  async resetCounter(name: string) { return this.mutate((state) => { this.counter(state, name).value = 0 }) }
  async setCounter(name: string, value: number) { return this.mutate((state) => { const counter = this.counter(state, name); if (Number.isFinite(value)) counter.value = value }) }

  async setEventState(group: string, value: string, options?: SetEventStateOptions) {
    let prevValue = ''
    let obsScene = ''
    const state = await this.mutate((s) => {
      const event = this.eventState(s, group)
      prevValue = event.value
      if (!event.options.includes(value)) event.options = [...event.options, value]
      event.value = value
      obsScene = event.obsScenes?.[value] || ''
    })
    const changed = prevValue !== value
    if (this.onEventStateChange && (changed || options?.forceObs)) {
      this.onEventStateChange({
        group,
        prevValue,
        value,
        obsScene,
        changed,
        source: options?.source ?? 'api',
        forceObs: Boolean(options?.forceObs),
      })
    }
    return state
  }
  async setTextAndEventState(
    params: { textGroup?: string; textValue?: string; eventGroup?: string; eventValue?: string },
    options?: SetEventStateOptions,
  ) {
    let prevValue = ''
    let obsScene = ''
    let hasEvent = false
    const state = await this.mutate((s) => {
      if (params.textGroup !== undefined && params.textValue !== undefined) {
        s.texts[params.textGroup] = { value: params.textValue.replace(/\r\n/g, '\n').slice(0, 5000) }
      }
      if (params.eventGroup !== undefined && params.eventValue !== undefined) {
        hasEvent = true
        const event = this.eventState(s, params.eventGroup)
        prevValue = event.value
        if (!event.options.includes(params.eventValue)) event.options = [...event.options, params.eventValue]
        event.value = params.eventValue
        obsScene = event.obsScenes?.[params.eventValue] || ''
      }
    })
    if (hasEvent && params.eventGroup !== undefined && params.eventValue !== undefined) {
      const changed = prevValue !== params.eventValue
      if (this.onEventStateChange && (changed || options?.forceObs)) {
        this.onEventStateChange({
          group: params.eventGroup,
          prevValue,
          value: params.eventValue,
          obsScene,
          changed,
          source: options?.source ?? 'internal',
          forceObs: Boolean(options?.forceObs),
        })
      }
    }
    return state
  }
  async addEventStateOption(group: string, option: string) { return this.mutate((state) => { const event = this.eventState(state, group); const clean = option.trim(); if (clean && !event.options.includes(clean)) event.options = [...event.options, clean]; if (!event.value && event.options.length) event.value = event.options[0] ?? '' }) }
  async setEventStateOptionColor(group: string, option: string, color: string) { return this.mutate((state) => { const event = this.eventState(state, group); if (!event.options.includes(option)) event.options = [...event.options, option]; const colors = event.colors ??= Object.create(null); const clean = color.trim(); if (clean) colors[option] = clean; else delete colors[option] }) }
  async setEventStateOptionObsScene(group: string, option: string, sceneName: string) {
    return this.mutate((state) => {
      const event = this.eventState(state, group)
      if (!event.options.includes(option)) event.options = [...event.options, option]
      const obsScenes = event.obsScenes ??= Object.create(null)
      const clean = sceneName.trim().slice(0, MAX_OBS_SCENE_LENGTH)
      if (clean) obsScenes[option] = clean
      else delete obsScenes[option]
    })
  }
  async removeEventStateOption(group: string, option: string) { return this.mutate((state) => { const event = this.eventState(state, group); event.options = event.options.filter((item) => item !== option); if (event.colors) delete event.colors[option]; if (event.obsScenes) delete event.obsScenes[option]; if (event.value === option) event.value = event.options[0] || '' }) }
  async setControlText(name: string, value: string) { return this.mutate((state) => { state.texts[name] = { value: value.replace(/\r\n/g, '\n').slice(0, 5000) } }) }

  async setControlHidden(key: string, hidden: boolean) {
    return this.mutate((state) => {
      if (hidden) state.hiddenControls[key] = true
      else delete state.hiddenControls[key]
    })
  }

  async setTextOverride(key: string, patch: { prefix?: string; suffix?: string }) {
    return this.mutate((state) => {
      const current = state.textOverrides[key] ?? { prefix: '', suffix: '' }
      state.textOverrides[key] = {
        prefix: typeof patch.prefix === 'string' ? patch.prefix.slice(0, MAX_OVERRIDE_TEXT_LENGTH) : current.prefix,
        suffix: typeof patch.suffix === 'string' ? patch.suffix.slice(0, MAX_OVERRIDE_TEXT_LENGTH) : current.suffix,
      }
    })
  }

  async clearTextOverride(key: string) {
    return this.mutate((state) => { delete state.textOverrides[key] })
  }

  async setPanelCollapsed(key: string, collapsed: boolean) {
    return this.mutate((state) => {
      if (collapsed) state.collapsedPanels[key] = true
      else delete state.collapsedPanels[key]
    })
  }

  async setPanelOrder(order: string[]) {
    return this.mutate((state) => {
      const seen = new Set<string>()
      const clean: string[] = []
      for (const key of order) {
        if (typeof key !== 'string' || seen.has(key) || validatePanelKey(key) !== null) continue
        seen.add(key)
        clean.push(key)
      }
      state.panelOrder = clean
    })
  }

  async startTimer(name: string, mode?: 'countdown' | 'countup', durationMs?: number, restart = false) {
    return this.mutate((state) => {
      const timer = this.timer(state, name)
      if (timer.isRunning && !restart) return
      if (mode === 'countdown' || mode === 'countup') timer.mode = mode
      if (Number.isFinite(durationMs)) timer.durationMs = Number(durationMs)
      if (restart) timer.pausedAccumMs = 0
      timer.startedAtMs = this.now()
      timer.isRunning = true
    })
  }
  async pauseTimer(name: string) { return this.mutate((state) => { const timer = this.timer(state, name); if (timer.isRunning && typeof timer.startedAtMs === 'number') timer.pausedAccumMs += this.now() - timer.startedAtMs; timer.startedAtMs = null; timer.isRunning = false }) }
  async resetTimer(name: string) { return this.mutate((state) => { const timer = this.timer(state, name); timer.startedAtMs = null; timer.pausedAccumMs = 0; timer.isRunning = false }) }
  async configureTimer(name: string, patch: { mode?: 'countdown' | 'countup'; durationMs?: number; continueBelowZero?: boolean }) { return this.mutate((state) => { const timer = this.timer(state, name); if (patch.mode === 'countdown' || patch.mode === 'countup') timer.mode = patch.mode; if (Number.isFinite(patch.durationMs)) timer.durationMs = Number(patch.durationMs); if (typeof patch.continueBelowZero === 'boolean') timer.continueBelowZero = patch.continueBelowZero }) }

  async mergeSlice(
    rawSlice: Partial<ControlStateData> | null | undefined,
    options: { overwrite?: boolean } = {}
  ): Promise<{ state: ControlStateData; restoredCount: number }> {
    const overwrite = Boolean(options.overwrite)
    const slice = normalizeControlState(rawSlice)
    let restoredCount = 0

    const state = await this.mutate((target) => {
      for (const [name, counter] of Object.entries(slice.counters)) {
        if (validateControlName(name)) continue
        if (!target.counters[name] || overwrite) {
          target.counters[name] = { ...counter }
          restoredCount++
        }
      }
      for (const [name, timer] of Object.entries(slice.timers)) {
        if (validateControlName(name)) continue
        if (!target.timers[name] || overwrite) {
          target.timers[name] = { ...timer }
          restoredCount++
        }
      }
      for (const [name, text] of Object.entries(slice.texts)) {
        if (validateControlName(name)) continue
        if (!target.texts[name] || overwrite) {
          target.texts[name] = { ...text }
          restoredCount++
        }
      }
      for (const [group, incoming] of Object.entries(slice.eventStates)) {
        if (validateControlName(group)) continue
        const existing = target.eventStates[group]
        if (!existing || overwrite) {
          target.eventStates[group] = {
            value: incoming.value,
            options: [...incoming.options],
            colors: incoming.colors ? { ...incoming.colors } : Object.create(null),
            obsScenes: incoming.obsScenes ? { ...incoming.obsScenes } : Object.create(null),
          }
          restoredCount++
        } else {
          let changed = false
          for (const opt of incoming.options) {
            if (!existing.options.includes(opt)) {
              existing.options.push(opt)
              changed = true
            }
          }
          if (incoming.colors) {
            const colors = existing.colors ??= Object.create(null)
            for (const [opt, color] of Object.entries(incoming.colors)) {
              if (!colors[opt]) {
                colors[opt] = color
                changed = true
              }
            }
          }
          if (incoming.obsScenes) {
            const obsScenes = existing.obsScenes ??= Object.create(null)
            for (const [opt, sceneName] of Object.entries(incoming.obsScenes)) {
              if (!obsScenes[opt]) {
                obsScenes[opt] = sceneName
                changed = true
              }
            }
          }
          if (!existing.value && incoming.value) {
            existing.value = incoming.value
            changed = true
          }
          if (changed) restoredCount++
        }
      }
      for (const [key, hidden] of Object.entries(slice.hiddenControls)) {
        if (hidden && (!target.hiddenControls[key] || overwrite)) {
          target.hiddenControls[key] = true
          restoredCount++
        }
      }
      for (const [key, override] of Object.entries(slice.textOverrides)) {
        if (!target.textOverrides[key] || overwrite) {
          target.textOverrides[key] = { ...override }
          restoredCount++
        }
      }
      for (const [key, collapsed] of Object.entries(slice.collapsedPanels)) {
        if (collapsed && !target.collapsedPanels[key]) {
          target.collapsedPanels[key] = true
        }
      }
      for (const key of slice.panelOrder) {
        if (!target.panelOrder.includes(key)) {
          target.panelOrder.push(key)
        }
      }
    })

    return { state, restoredCount }
  }
}
