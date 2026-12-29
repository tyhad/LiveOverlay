import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ControlStateStore } from '../src/control-state.ts'
import {
  loadObsConfigFile,
  normalizeObsConfig,
  redactObsConfig,
  saveObsConfigFile,
} from '../src/obs-config.ts'
import {
  ObsConnector,
  computeObsAuth,
  syncEventStatesFromObsScene,
} from '../src/obs-connector.ts'

class FakeWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    this.closeCode = null
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) || []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type) || []
    this.listeners.set(type, list.filter((fn) => fn !== listener))
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close(code = 1000) {
    if (this.closed) return
    this.closed = true
    this.closeCode = code
    this.readyState = 3
    this.emit('close', { code })
  }

  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) {
      fn(event)
    }
  }

  receive(payload) {
    this.emit('message', { data: JSON.stringify(payload) })
  }
}

function makeHarness(initialControlState = null) {
  let saved = initialControlState
  let clock = 1_000
  const sockets = []
  const timers = []
  const obsEvents = []

  const connector = new ObsConnector({
    wsFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    now: () => clock,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: (entry) => {
      if (entry) entry.cleared = true
    },
    onProgramSceneChanged: async (sceneName) => {
      obsEvents.push(sceneName)
      await syncEventStatesFromObsScene(store, sceneName)
    },
  })

  const store = new ControlStateStore(
    {
      load: async () => saved,
      save: async (state) => { saved = JSON.parse(JSON.stringify(state)) },
    },
    () => clock,
    (ev) => {
      if (ev.source === 'obs' || !ev.obsScene) return
      if (!ev.changed && !ev.forceObs) return
      void connector.setCurrentProgramScene(ev.obsScene)
    },
  )

  const completeHandshake = async (ws, { auth = false, scenes = [], currentScene = '' } = {}) => {
    ws.receive({
      op: 0,
      d: {
        obsWebSocketVersion: '5.5.0',
        rpcVersion: 1,
        ...(auth ? { authentication: { challenge: 'test-challenge', salt: 'test-salt' } } : {}),
      },
    })
    const identify = ws.sent.find((m) => m.op === 1)
    assert.ok(identify, 'Expected Identify packet')
    ws.receive({ op: 2, d: { negotiatedRpcVersion: 1 } })
    const getList = ws.sent.find((m) => m.op === 6 && m.d.requestType === 'GetSceneList')
    assert.ok(getList, 'Expected GetSceneList request after Identified')
    ws.receive({
      op: 7,
      d: {
        requestType: 'GetSceneList',
        requestId: getList.d.requestId,
        requestStatus: { result: true, code: 100 },
        responseData: {
          currentProgramSceneName: currentScene,
          scenes,
        },
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    return identify
  }

  return {
    connector,
    store,
    sockets,
    timers,
    obsEvents,
    advanceClock: (ms) => { clock += ms },
    completeHandshake,
  }
}

test('computeObsAuth matches SHA-256 base64 v5 specification', () => {
  const password = 'supersecretpassword'
  const salt = 'somesalt'
  const challenge = 'somechallenge'
  const secret = createHash('sha256').update(password + salt).digest('base64')
  const expected = createHash('sha256').update(secret + challenge).digest('base64')
  assert.equal(computeObsAuth(password, salt, challenge), expected)
})

test('normalizeObsConfig, saveObsConfigFile, and redactObsConfig handle password safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'liveoverlay-obs-cfg-'))
  try {
    const file = join(dir, 'obs-config.json')
    const initial = await loadObsConfigFile(file)
    assert.deepEqual(initial, { enabled: false, host: '127.0.0.1', port: 4455, password: '' })

    const parsed = normalizeObsConfig({ enabled: true, host: 'ws://192.168.1.10:4466/', password: 'pw 123' })
    assert.deepEqual(parsed, { enabled: true, host: '192.168.1.10', port: 4466, password: 'pw 123' })

    const saved1 = await saveObsConfigFile(file, { enabled: true, host: '127.0.0.1', port: 4455, password: 'secret-value' })
    assert.equal(saved1.password, 'secret-value')
    assert.deepEqual(redactObsConfig(saved1), { enabled: true, host: '127.0.0.1', port: 4455, hasPassword: true })

    // Updating enabled/port without password preserves existing password
    const saved2 = await saveObsConfigFile(file, { enabled: false, port: 4456 })
    assert.equal(saved2.password, 'secret-value')
    assert.equal(saved2.port, 4456)
    assert.equal(saved2.enabled, false)

    // Explicit clearPassword removes stored password
    const saved3 = await saveObsConfigFile(file, { clearPassword: true })
    assert.equal(saved3.password, '')
    assert.equal(redactObsConfig(saved3).hasPassword, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OBS WebSocket v5 auth handshake, scene sorting, and no side-effect on initial connect', async () => {
  const h = makeHarness({
    counters: {},
    eventStates: {
      SESSION_PHASE: {
        value: 'PRE-RACE',
        options: ['PRE-RACE', 'LIVE'],
        obsScenes: { 'PRE-RACE': 'Scene Pre-Race', LIVE: 'Scene Race' },
      },
    },
    timers: {},
    texts: {},
  })

  h.connector.applyConfig({ enabled: true, host: '127.0.0.1', port: 4455, password: 'my-pw' })
  assert.equal(h.sockets.length, 1)
  const ws = h.sockets[0]
  assert.equal(ws.url, 'ws://127.0.0.1:4455')

  const identify = await h.completeHandshake(ws, {
    auth: true,
    currentScene: 'Scene Race',
    scenes: [
      { sceneName: 'Scene Post-Race', sceneIndex: 0 },
      { sceneName: 'Scene Race', sceneIndex: 2 },
      { sceneName: 'Scene Pre-Race', sceneIndex: 1 },
    ],
  })

  assert.equal(identify.d.authentication, computeObsAuth('my-pw', 'test-salt', 'test-challenge'))
  assert.equal(identify.d.eventSubscriptions, 5)
  const status = h.connector.getStatus()
  assert.equal(status.state, 'connected')
  assert.equal(status.currentScene, 'Scene Race')
  assert.deepEqual(status.scenes, ['Scene Race', 'Scene Pre-Race', 'Scene Post-Race'])
  // Connecting must NOT force Event State to change or trigger OBS switch
  assert.equal(h.obsEvents.length, 0)
  assert.equal((await h.store.read()).eventStates.SESSION_PHASE.value, 'PRE-RACE')
})

test('2-way sync anti-loop, idempotent API calls, and manual forceObs', async () => {
  const h = makeHarness({
    counters: {},
    eventStates: {
      SESSION_PHASE: {
        value: 'PRE-RACE',
        options: ['PRE-RACE', 'LIVE', 'POST-RACE'],
        obsScenes: { 'PRE-RACE': 'Scene Pre-Race', LIVE: 'Scene Race', 'POST-RACE': 'Scene Post-Race' },
      },
    },
    timers: {},
    texts: {},
  })

  h.connector.applyConfig({ enabled: true, host: '127.0.0.1', port: 4455, password: '' })
  const ws = h.sockets[0]
  await h.completeHandshake(ws, {
    currentScene: 'Scene Pre-Race',
    scenes: [{ sceneName: 'Scene Pre-Race', sceneIndex: 2 }, { sceneName: 'Scene Race', sceneIndex: 1 }, { sceneName: 'Scene Post-Race', sceneIndex: 0 }],
  })

  const switchRequests = () => ws.sent.filter((m) => m.op === 6 && m.d.requestType === 'SetCurrentProgramScene')

  // 1. API changes Event State -> sends SetCurrentProgramScene
  await h.store.setEventState('SESSION_PHASE', 'LIVE', { source: 'api' })
  assert.equal(switchRequests().length, 1)
  assert.equal(switchRequests()[0].d.requestData.sceneName, 'Scene Race')

  // Resolve switch request
  ws.receive({
    op: 7,
    d: { requestType: 'SetCurrentProgramScene', requestId: switchRequests()[0].d.requestId, requestStatus: { result: true, code: 100 } },
  })
  // Incoming OBS echo for 'Scene Race' must be suppressed (no bounce)
  ws.receive({ op: 5, d: { eventType: 'CurrentProgramSceneChanged', eventData: { sceneName: 'Scene Race' } } })
  assert.equal(h.obsEvents.length, 0)
  assert.equal(switchRequests().length, 1)

  // 2. Repeated API call with same value (e.g. theDirector idempotent tick) does NOT switch OBS
  ws.receive({ op: 5, d: { eventType: 'CurrentProgramSceneChanged', eventData: { sceneName: 'BRB' } } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.connector.getStatus().currentScene, 'BRB')
  await h.store.setEventState('SESSION_PHASE', 'LIVE', { source: 'api' })
  assert.equal(switchRequests().length, 1)

  // 3. Manual /control click with forceObs: true pulls OBS back from unmapped 'BRB' scene
  await h.store.setEventState('SESSION_PHASE', 'LIVE', { source: 'control', forceObs: true })
  assert.equal(switchRequests().length, 2)
  assert.equal(switchRequests()[1].d.requestData.sceneName, 'Scene Race')
  ws.receive({
    op: 7,
    d: { requestType: 'SetCurrentProgramScene', requestId: switchRequests()[1].d.requestId, requestStatus: { result: true, code: 100 } },
  })
  await new Promise((r) => setTimeout(r, 10))

  // Clicking already-active pill when OBS is already on target scene skips redundant send
  await h.store.setEventState('SESSION_PHASE', 'LIVE', { source: 'control', forceObs: true })
  assert.equal(switchRequests().length, 2)

  // 4. Manual OBS switch updates Event State without bouncing SetCurrentProgramScene back
  ws.receive({ op: 5, d: { eventType: 'CurrentProgramSceneChanged', eventData: { sceneName: 'Scene Post-Race' } } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal((await h.store.read()).eventStates.SESSION_PHASE.value, 'POST-RACE')
  assert.equal(switchRequests().length, 2)
})

test('multiple options mapped to same OBS scene keep current matching option', async () => {
  const h = makeHarness({
    counters: {},
    eventStates: {
      MODE: {
        value: 'LIVE-ALT',
        options: ['LIVE-MAIN', 'LIVE-ALT', 'BREAK'],
        obsScenes: { 'LIVE-MAIN': 'Main', 'LIVE-ALT': 'Main', BREAK: 'Break' },
      },
    },
    timers: {},
    texts: {},
  })

  const t1 = await syncEventStatesFromObsScene(h.store, 'Main')
  assert.equal(t1.length, 0)
  assert.equal((await h.store.read()).eventStates.MODE.value, 'LIVE-ALT')

  const t2 = await syncEventStatesFromObsScene(h.store, 'Break')
  assert.equal(t2.length, 1)
  assert.equal(t2[0].nextValue, 'BREAK')

  const t3 = await syncEventStatesFromObsScene(h.store, 'Main')
  assert.equal(t3.length, 1)
  assert.equal(t3[0].nextValue, 'LIVE-MAIN')
})

test('close code 4009 stops auto-reconnect while transient close schedules backoff, and scene list events update status', async () => {
  const h = makeHarness()
  h.connector.applyConfig({ enabled: true, host: '127.0.0.1', port: 4455, password: 'bad' })
  const ws1 = h.sockets[0]
  ws1.close(4009)
  assert.equal(h.connector.getStatus().state, 'error')
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0)

  // Manual reconnect retries
  h.connector.reconnect()
  assert.equal(h.sockets.length, 2)
  const ws2 = h.sockets[1]
  await h.completeHandshake(ws2, {
    currentScene: 'Old Scene',
    scenes: [{ sceneName: 'Old Scene', sceneIndex: 0 }],
  })

  ws2.receive({
    op: 5,
    d: {
      eventType: 'SceneListChanged',
      eventData: { scenes: [{ sceneName: 'A', sceneIndex: 0 }, { sceneName: 'B', sceneIndex: 1 }] },
    },
  })
  assert.deepEqual(h.connector.getStatus().scenes, ['B', 'A'])

  ws2.receive({
    op: 5,
    d: {
      eventType: 'SceneNameChanged',
      eventData: { oldSceneName: 'Old Scene', sceneName: 'Renamed Scene' },
    },
  })
  assert.equal(h.connector.getStatus().currentScene, 'Renamed Scene')

  // Transient disconnect schedules reconnect timer
  ws2.close(1006)
  assert.equal(h.connector.getStatus().state, 'disconnected')
  const activeTimers = h.timers.filter((t) => !t.cleared && t.ms === 2000)
  assert.equal(activeTimers.length, 1)
})
