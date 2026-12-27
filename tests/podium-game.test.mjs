import { afterEach, describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ControlStateStore } from '../src/control-state'
import {
  buildDriverAliasIndex,
  createIdlePodiumState,
  formatPodiumOverlay,
  ingestPodiumChat,
  lockPodiumSession,
  openPodiumSession,
  parsePodiumPrediction,
  resolvePodiumSession,
  sanitizePodiumText,
  scorePodiumPicks,
} from '../src/podium-game'
import { PodiumService, createPodiumPlugin } from '../src/podium-service'
import { PodiumStore } from '../src/podium-store'

const tempDirs = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'podium-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function memoryControlStore() {
  let saved = null
  return new ControlStateStore({
    load: async () => saved,
    save: async (state) => {
      saved = JSON.parse(JSON.stringify(state))
    },
  })
}

describe('podium-game pure engine', () => {
  const index = buildDriverAliasIndex()

  test('parses !podium and !p with TLAs, nicknames, full names, numbered lists, and separators', () => {
    expect(parsePodiumPrediction('!podium VER NOR ANT', index)?.picks).toEqual(['VER', 'NOR', 'ANT'])
    expect(parsePodiumPrediction('!p ANT, RUS / VER', index)?.picks).toEqual(['ANT', 'RUS', 'VER'])
    expect(parsePodiumPrediction('!podium 1.ANT 2.RUS 3.VER', index)?.picks).toEqual(['ANT', 'RUS', 'VER'])
    expect(parsePodiumPrediction('!p 1) max, 2) norris, 3) kimi', index)?.picks).toEqual(['VER', 'NOR', 'ANT'])
    expect(parsePodiumPrediction('!podium checo; ollie; gabi', index)?.picks).toEqual(['PER', 'BEA', 'BOR'])
    expect(parsePodiumPrediction('!podium Max Verstappen, Lando Norris, Isack Hadjar', index)?.picks).toEqual(['VER', 'NOR', 'HAD'])
    expect(parsePodiumPrediction('!P P1:LEC P2:HAM P3:PIA', index)?.picks).toEqual(['LEC', 'HAM', 'PIA'])
    expect(parsePodiumPrediction('!podium VER-NOR-ANT', index)?.picks).toEqual(['VER', 'NOR', 'ANT'])
    expect(parsePodiumPrediction('!p P1=VER > P2=NOR > P3=ANT', index)?.picks).toEqual(['VER', 'NOR', 'ANT'])

    // Multi-word F1GStats driver names ("Andrea Kimi Antonelli", "Nico Hülkenberg", "Ryo Hirakawa")
    const f1gIndex = buildDriverAliasIndex([
      { tla: 'ANT', firstName: 'Andrea', lastName: 'Antonelli', fullName: 'Andrea Kimi Antonelli' },
      { tla: 'HUL', firstName: 'Nico', lastName: 'Hülkenberg', fullName: 'Nico Hülkenberg' },
      { tla: 'HIR', firstName: 'Ryo', lastName: 'Hirakawa', fullName: 'Ryo Hirakawa' },
    ])
    expect(parsePodiumPrediction('!podium VER NOR antonelli', f1gIndex)?.picks).toEqual(['VER', 'NOR', 'ANT'])
    expect(parsePodiumPrediction('!podium Kimi Antonelli, Hulkenberg, Hirakawa', f1gIndex)?.picks).toEqual(['ANT', 'HUL', 'HIR'])
  })

  test('rejects duplicates, fewer/more than 3 drivers, non-commands, and unknown/ambiguous tokens', () => {
    expect(parsePodiumPrediction('VER NOR ANT', index)).toBeNull()
    expect(parsePodiumPrediction('!podium VER VER NOR', index)).toBeNull()
    expect(parsePodiumPrediction('!podium VER NOR', index)).toBeNull()
    expect(parsePodiumPrediction('!podium VER NOR ANT LEC', index)).toBeNull()
    expect(parsePodiumPrediction('!podium VER NOR UNKNOWN', index)).toBeNull()

    const ambIndex = buildDriverAliasIndex([
      { tla: 'MSC', firstName: 'Mick', lastName: 'Schumacher', fullName: 'Mick Schumacher' },
      { tla: 'RSC', firstName: 'Ralf', lastName: 'Schumacher', fullName: 'Ralf Schumacher' },
    ])
    expect(parsePodiumPrediction('!podium VER NOR Schumacher', ambIndex)).toBeNull()
    expect(parsePodiumPrediction('!podium VER NOR Mick Schumacher', ambIndex)?.picks).toEqual(['VER', 'NOR', 'MSC'])
  })

  test('tracks revisions before LOCKED using only last valid prediction and rejects chats after LOCKED', () => {
    let state = createIdlePodiumState()
    state = openPodiumSession(state, { raceId: '2026-qatar-race', source: 'manual' }, 1_000).state

    state = ingestPodiumChat(state, {
      platform: 'tiktok',
      author: 'Budi_F1',
      message: '!podium VER NOR LEC',
      ts: 2_000,
      seq: 1,
    }, index).state

    state = ingestPodiumChat(state, {
      platform: 'tiktok',
      author: 'budi_f1',
      message: '!podium ANT RUS VER',
      ts: 5_000,
      seq: 2,
    }, index).state

    const p = state.participants['tiktok:budi_f1']
    expect(p).toBeDefined()
    expect(p.picks).toEqual(['ANT', 'RUS', 'VER'])
    expect(p.ts).toBe(5_000)
    expect(p.seq).toBe(2)
    expect(p.revisions.length).toBe(1)
    expect(p.revisions[0].picks).toEqual(['VER', 'NOR', 'LEC'])

    state = lockPodiumSession(state, { source: 'manual' }, 6_000).state
    const afterLock = ingestPodiumChat(state, {
      platform: 'youtube',
      author: 'LateViewer',
      message: '!podium ANT VER HAM',
      ts: 7_000,
      seq: 3,
    }, index)
    expect(afterLock.changed).toBe(false)
    expect(afterLock.state.participants['youtube:lateviewer']).toBeUndefined()
  })

  test('scores exact (+3), near (+1), miss (+0), clean sweep (+1 = 10), tie-breaker ts ASC, and 0-winner case', () => {
    expect(scorePodiumPicks(['ANT', 'RUS', 'VER'], ['ANT', 'VER', 'HAM'])).toEqual({
      score: 4,
      exactCount: 1,
      statuses: ['hit', 'miss', 'near'],
    })
    expect(scorePodiumPicks(['ANT', 'VER', 'HAM'], ['ANT', 'VER', 'HAM'])).toEqual({
      score: 10,
      exactCount: 3,
      statuses: ['hit', 'hit', 'hit'],
    })

    // Tie-breaker: budi revised later (ts=5000) vs ani earlier (ts=3000) -> ani wins
    let state = openPodiumSession(createIdlePodiumState(), { raceId: 'tie-test' }, 1_000).state
    state = ingestPodiumChat(state, { platform: 'tiktok', author: 'budi', message: '!podium VER NOR ANT', ts: 2_000, seq: 1 }, index).state
    state = ingestPodiumChat(state, { platform: 'youtube', author: 'ani', message: '!podium ANT VER HAM', ts: 3_000, seq: 2 }, index).state
    state = ingestPodiumChat(state, { platform: 'tiktok', author: 'budi', message: '!podium ANT VER HAM', ts: 5_000, seq: 3 }, index).state

    const resolved = resolvePodiumSession(state, { actual: ['ANT', 'VER', 'HAM'] }, 10_000, index)
    expect(resolved.ok).toBe(true)
    expect(resolved.state.winner?.key).toBe('youtube:ani')
    expect(resolved.state.winner?.score).toBe(10)

    const overlay = formatPodiumOverlay(resolved.state, index)
    expect(overlay.eventState).toBe('RESOLVED')
    expect(overlay.text).toContain('🏆 PEMENANG TEBAK PODIUM · 10/10 pts')
    expect(overlay.text).toContain('Hasil: 1.ANT  2.VER  3.HAM')

    // Zero-winner case
    let zeroState = openPodiumSession(createIdlePodiumState(), { raceId: 'zero-test' }, 1_000).state
    zeroState = ingestPodiumChat(zeroState, { platform: 'tiktok', author: 'miss', message: '!podium STR BOT COL', ts: 2_000, seq: 1 }, index).state
    const zeroResolved = resolvePodiumSession(zeroState, { actual: ['ANT', 'VER', 'HAM'] }, 5_000, index)
    expect(zeroResolved.state.winner).toBeNull()
    expect(formatPodiumOverlay(zeroResolved.state, index).text).toContain('Belum ada yang tepat menebak podium kali ini')
  })

  test('highlights 3 driver tokens with hit/miss/near markers and strips \\uE000-\\uE004 from viewer input', () => {
    const spoofAttempt = '!podium \uE002hit\uE003ANT\uE004 \uE000tiktok\uE001RUS VER'
    expect(sanitizePodiumText(spoofAttempt)).toBe('!podium hitANT tiktokRUS VER')

    let state = openPodiumSession(createIdlePodiumState(), { raceId: 'color-test' }, 1_000).state
    state = ingestPodiumChat(state, {
      platform: 'tiktok',
      author: 'budi\uE002_f1',
      message: '!podium ANT \uE002RUS\uE003 \uE004VER',
      ts: 1795967594000, // 22:53:14 WIB
      seq: 1,
    }, index).state

    const resolved = resolvePodiumSession(state, { actual: ['ANT', 'VER', 'HAM'] }, 1795968000000, index)
    const overlay = formatPodiumOverlay(resolved.state, index)
    expect(overlay.text).toContain('@budi_f1 · ')
    expect(overlay.text).not.toContain('\uE000')
    expect(overlay.text).toContain('"!podium \uE002hit\uE003ANT\uE004 \uE002miss\uE003RUS\uE004 \uE002near\uE003VER\uE004"')
  })
})

describe('PodiumStore, PodiumService & /api/podium/* HTTP contract', () => {
  test('atomic persistence across reload and history upsert on re-resolve', async () => {
    const dir = makeTempDir()
    const statePath = join(dir, 'podium-state.json')
    const historyPath = join(dir, 'podium-history.json')

    const store1 = new PodiumStore({ statePath, historyPath })
    const ctl1 = memoryControlStore()
    const svc1 = new PodiumService({ store: store1, controlStateStore: ctl1, lockBannerMs: 30, openDebounceMs: 10 })

    await svc1.init()
    await svc1.open({ raceId: '2026-qatar-race', sessionName: 'Qatar GP', kind: 'race', source: 'auto' })
    svc1.ingestChat({ seq: 1, id: 'c1', platform: 'tiktok', author: 'andi', message: '!podium ANT VER HAM', ts: 10_000 })
    await svc1.flush()
    svc1.dispose()

    // Reload from disk in a fresh service instance
    const store2 = new PodiumStore({ statePath, historyPath })
    const ctl2 = memoryControlStore()
    const svc2 = new PodiumService({ store: store2, controlStateStore: ctl2, lockBannerMs: 30, openDebounceMs: 10 })
    await svc2.init()
    expect(svc2.getSnapshot().phase).toBe('OPEN')
    expect(svc2.getSnapshot().count).toBe(1)

    await svc2.lock({ raceId: '2026-qatar-race', source: 'auto' })
    expect((await ctl2.read()).texts['TEBAK PODIUM'].value).toContain('TEBAK PODIUM DIKUNCI')
    expect((await ctl2.read()).eventStates['PODIUM_STATE'].value).toBe('LOCKED')

    // Wait for lock banner auto-hide (30ms in test)
    await new Promise((r) => setTimeout(r, 60))
    expect((await ctl2.read()).texts['TEBAK PODIUM'].value).toBe('')
    expect((await ctl2.read()).eventStates['PODIUM_STATE'].value).toBe('HIDDEN')

    // Resolve and then Re-resolve (post-race penalty) -> upserts without duplicate in podium-history.json
    await svc2.resolve({ actual: ['VER', 'ANT', 'HAM'], raceId: '2026-qatar-race', source: 'auto' })
    await svc2.resolve({ actual: ['ANT', 'VER', 'HAM'], raceId: '2026-qatar-race', source: 'manual' })

    const history = await svc2.getHistory()
    expect(history.races.length).toBe(1)
    expect(history.races[0].actualPodium).toEqual(['ANT', 'VER', 'HAM'])
    expect(history.races[0].scores[0].score).toBe(10)
    svc2.dispose()
  })

  test('HTTP endpoints enforce SETTINGS_SECRET, idempotency, and manual-override precedence', async () => {
    const dir = makeTempDir()
    const store = new PodiumStore({ statePath: join(dir, 'state.json'), historyPath: join(dir, 'history.json') })
    const ctl = memoryControlStore()
    const service = new PodiumService({ store, controlStateStore: ctl, lockBannerMs: 50 })
    await service.init()

    const SECRET = 'test-podium-secret-123'
    const app = new Elysia()
      .onBeforeHandle(({ request, headers, set }) => {
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return
        const auth = headers['authorization'] || headers['x-secret-token'] || ''
        if (auth.replace(/^Bearer\s+/i, '') !== SECRET) {
          set.status = 401
          return { success: false, message: 'Unauthorized' }
        }
      })
      .use(createPodiumPlugin(service))

    const req = async (path, method = 'GET', body, token) => {
      const res = await app.handle(
        new Request(`http://127.0.0.1:3000${path}`, {
          method,
          headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { 'X-Secret-Token': token } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
      )
      return { status: res.status, json: await res.json() }
    }

    // GET open, POST requires secret
    expect((await req('/api/podium/state')).status).toBe(200)
    expect((await req('/api/podium/open', 'POST', { raceId: 'r1', source: 'auto' })).status).toBe(401)

    // Auto open + idempotent repeat
    const open1 = await req('/api/podium/open', 'POST', { raceId: 'r1', source: 'auto' }, SECRET)
    expect(open1.status).toBe(200)
    expect(open1.json.changed).toBe(true)

    const open2 = await req('/api/podium/open', 'POST', { raceId: 'r1', source: 'auto' }, SECRET)
    expect(open2.status).toBe(200)
    expect(open2.json.changed).toBe(false)

    // Manual LOCK blocks auto OPEN for same raceId
    await req('/api/podium/lock', 'POST', { raceId: 'r1', source: 'manual' }, SECRET)
    const autoOpenBlocked = await req('/api/podium/open', 'POST', { raceId: 'r1', source: 'auto' }, SECRET)
    expect(autoOpenBlocked.json.changed).toBe(false)
    expect(autoOpenBlocked.json.ignored).toBe('manual_override')

    // Manual RESOLVE blocks auto RESOLVE for same raceId
    await req('/api/podium/resolve', 'POST', { actual: ['ANT', 'VER', 'HAM'], raceId: 'r1', source: 'manual' }, SECRET)
    const autoResolveBlocked = await req('/api/podium/resolve', 'POST', { actual: ['NOR', 'PIA', 'LEC'], raceId: 'r1', source: 'auto' }, SECRET)
    expect(autoResolveBlocked.json.changed).toBe(false)
    expect(autoResolveBlocked.json.ignored).toBe('manual_override')

    // Manual RESET blocks subsequent auto OPEN for same raceId
    await req('/api/podium/reset', 'POST', {}, SECRET)
    const autoAfterReset = await req('/api/podium/open', 'POST', { raceId: 'r1', source: 'auto' }, SECRET)
    expect(autoAfterReset.json.changed).toBe(false)
    expect(autoAfterReset.json.ignored).toBe('manual_override')

    // Host manual OPEN ("manual-...") before theDirector auto OPEN adopts raceId WITHOUT wiping participants!
    await req('/api/podium/open', 'POST', { source: 'manual' }, SECRET)
    service.ingestChat({ seq: 99, id: 'early1', platform: 'tiktok', author: 'early_bird', message: '!podium ANT VER NOR', ts: 50_000 })
    expect(service.getSnapshot().count).toBe(1)

    const adopted = await req('/api/podium/open', 'POST', {
      raceId: '2026-1250-9902-race',
      sessionName: 'Abu Dhabi GP — Race',
      kind: 'race',
      source: 'auto',
    }, SECRET)
    expect(adopted.status).toBe(200)
    expect(adopted.json.state.count).toBe(1)
    expect(adopted.json.state.raceMeta.raceId).toBe('2026-1250-9902-race')
    expect(adopted.json.state.raceMeta.sessionName).toBe('Abu Dhabi GP — Race')

    service.dispose()
  })

  test('preserves twitch platform across ingest and state normalization', () => {
    const index = buildDriverAliasIndex()
    let state = createIdlePodiumState()
    state = openPodiumSession(state, { raceId: 'tw-test', source: 'manual' }, 1_000).state
    state = ingestPodiumChat(state, {
      platform: 'twitch',
      author: 'TwitchRacer',
      message: '!podium VER NOR ANT',
      ts: 2_000,
      seq: 1,
    }, index).state
    state = resolvePodiumSession(state, { actual: ['VER', 'NOR', 'ANT'], source: 'manual' }, 3_000, index).state
    expect(state.participants['twitch:twitchracer']?.platform).toBe('twitch')
    expect(state.winner?.platform).toBe('twitch')
  })
})
