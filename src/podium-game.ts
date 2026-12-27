import type { ChatEvent, ChatPlatform } from './chat-types'

export type PodiumPhase = 'IDLE' | 'OPEN' | 'LOCKED' | 'RESOLVED'
export type PodiumOverlayState = 'HIDDEN' | 'OPEN' | 'LOCKED' | 'RESOLVED'
export type PickAccuracy = 'hit' | 'near' | 'miss'
export type PodiumMutationSource = 'auto' | 'manual'

export interface PodiumDriverInfo {
  tla: string
  firstName?: string
  lastName?: string
  fullName?: string
}

export interface PodiumRaceMeta {
  raceId: string
  season: number | null
  round: number | null
  sessionName: string | null
  kind: 'race' | 'sprint' | null
}

export interface PodiumRevision {
  picks: [string, string, string]
  rawMessage: string
  ts: number
  seq: number
}

export interface PodiumParticipant {
  key: string
  platform: ChatPlatform
  author: string
  picks: [string, string, string]
  rawMessage: string
  ts: number
  seq: number
  revisions: PodiumRevision[]
}

export interface PodiumScoredParticipant {
  key: string
  platform: ChatPlatform
  author: string
  picks: [string, string, string]
  rawMessage: string
  ts: number
  seq: number
  score: number
  exactCount: number
  statuses: [PickAccuracy, PickAccuracy, PickAccuracy]
  revisions: PodiumRevision[]
}

export interface PodiumManualOverrideFlags {
  locked: boolean
  resolved: boolean
  reset: boolean
}

export interface PodiumGameState {
  phase: PodiumPhase
  raceMeta: PodiumRaceMeta | null
  drivers: PodiumDriverInfo[]
  openedAt: number | null
  lockedAt: number | null
  resolvedAt: number | null
  overlayVisible: boolean
  manualOverrideFlags: PodiumManualOverrideFlags
  dismissedRaceIds: string[]
  actualPodium: [string, string, string] | null
  participants: Record<string, PodiumParticipant>
  winner: PodiumScoredParticipant | null
  runnerUps: PodiumScoredParticipant[]
}

export interface PodiumHistoryScoreEntry {
  key: string
  platform: ChatPlatform
  author: string
  picks: [string, string, string]
  score: number
  exactCount: number
  ts: number
}

export interface PodiumHistoryRace {
  raceId: string
  season: number | null
  round: number | null
  sessionName: string | null
  kind: 'race' | 'sprint' | null
  resolvedAt: number
  actualPodium: [string, string, string]
  winnerKey: string | null
  scores: PodiumHistoryScoreEntry[]
}

export const BUILTIN_F1_2026_DRIVERS: PodiumDriverInfo[] = [
  { tla: 'LEC', firstName: 'Charles', lastName: 'Leclerc', fullName: 'Charles Leclerc' },
  { tla: 'HAM', firstName: 'Lewis', lastName: 'Hamilton', fullName: 'Lewis Hamilton' },
  { tla: 'VER', firstName: 'Max', lastName: 'Verstappen', fullName: 'Max Verstappen' },
  { tla: 'HAD', firstName: 'Isack', lastName: 'Hadjar', fullName: 'Isack Hadjar' },
  { tla: 'NOR', firstName: 'Lando', lastName: 'Norris', fullName: 'Lando Norris' },
  { tla: 'PIA', firstName: 'Oscar', lastName: 'Piastri', fullName: 'Oscar Piastri' },
  { tla: 'RUS', firstName: 'George', lastName: 'Russell', fullName: 'George Russell' },
  { tla: 'ANT', firstName: 'Kimi', lastName: 'Antonelli', fullName: 'Kimi Antonelli' },
  { tla: 'ALO', firstName: 'Fernando', lastName: 'Alonso', fullName: 'Fernando Alonso' },
  { tla: 'STR', firstName: 'Lance', lastName: 'Stroll', fullName: 'Lance Stroll' },
  { tla: 'GAS', firstName: 'Pierre', lastName: 'Gasly', fullName: 'Pierre Gasly' },
  { tla: 'COL', firstName: 'Franco', lastName: 'Colapinto', fullName: 'Franco Colapinto' },
  { tla: 'ALB', firstName: 'Alex', lastName: 'Albon', fullName: 'Alex Albon' },
  { tla: 'SAI', firstName: 'Carlos', lastName: 'Sainz', fullName: 'Carlos Sainz' },
  { tla: 'LAW', firstName: 'Liam', lastName: 'Lawson', fullName: 'Liam Lawson' },
  { tla: 'LIN', firstName: 'Arvid', lastName: 'Lindblad', fullName: 'Arvid Lindblad' },
  { tla: 'OCO', firstName: 'Esteban', lastName: 'Ocon', fullName: 'Esteban Ocon' },
  { tla: 'BEA', firstName: 'Oliver', lastName: 'Bearman', fullName: 'Oliver Bearman' },
  { tla: 'HUL', firstName: 'Nico', lastName: 'Hulkenberg', fullName: 'Nico Hulkenberg' },
  { tla: 'BOR', firstName: 'Gabriel', lastName: 'Bortoleto', fullName: 'Gabriel Bortoleto' },
  { tla: 'PER', firstName: 'Sergio', lastName: 'Perez', fullName: 'Sergio Perez' },
  { tla: 'BOT', firstName: 'Valtteri', lastName: 'Bottas', fullName: 'Valtteri Bottas' },
  { tla: 'TSU', firstName: 'Yuki', lastName: 'Tsunoda', fullName: 'Yuki Tsunoda' },
]

export const BUILTIN_DRIVER_NICKNAMES: Record<string, string> = {
  max: 'VER',
  kimi: 'ANT',
  lando: 'NOR',
  oscar: 'PIA',
  charles: 'LEC',
  lewis: 'HAM',
  george: 'RUS',
  yuki: 'TSU',
  checo: 'PER',
  ollie: 'BEA',
  franco: 'COL',
  liam: 'LAW',
  carlos: 'SAI',
  fernando: 'ALO',
  alex: 'ALB',
  nico: 'HUL',
  gabi: 'BOR',
  arvid: 'LIN',
  esteban: 'OCO',
  pierre: 'GAS',
  valtteri: 'BOT',
  lance: 'STR',
  isack: 'HAD',
  nando: 'ALO',
  hulk: 'HUL',
  albono: 'ALB',
  sharl: 'LEC',
  andrea: 'ANT',
}

export interface DriverAliasIndex {
  drivers: PodiumDriverInfo[]
  validTlas: Set<string>
  single: Map<string, string | 'AMBIGUOUS'>
  fullNameMap: Map<string, string | 'AMBIGUOUS'>
}

export interface ParsedTokenSpan {
  tla: string
  start: number
  end: number
}

export interface ParsedPodiumPrediction {
  picks: [string, string, string]
  spans: [ParsedTokenSpan, ParsedTokenSpan, ParsedTokenSpan]
  sanitizedMessage: string
}

const MAX_REVISIONS = 10
const MAX_DISMISSED_RACE_IDS = 20

/** Strip private-use marker characters (\uE000-\uE004) to prevent viewer spoofing/XSS. */
export function sanitizePodiumText(value: string): string {
  return String(value ?? '').replace(/[\uE000-\uE004]/g, '')
}

function normalizeToken(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function normalizeDriverEntry(raw: PodiumDriverInfo): PodiumDriverInfo | null {
  const tla = String(raw?.tla || '').trim().toUpperCase()
  if (!/^[A-Z0-9]{2,4}$/.test(tla)) return null
  const firstName = typeof raw.firstName === 'string' && raw.firstName.trim() ? raw.firstName.trim() : undefined
  const lastName = typeof raw.lastName === 'string' && raw.lastName.trim() ? raw.lastName.trim() : undefined
  const fullName = typeof raw.fullName === 'string' && raw.fullName.trim()
    ? raw.fullName.trim()
    : (firstName && lastName ? `${firstName} ${lastName}` : undefined)
  return {
    tla,
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(fullName ? { fullName } : {}),
  }
}

function setAlias(map: Map<string, string | 'AMBIGUOUS'>, key: string, tla: string): void {
  if (!key) return
  const existing = map.get(key)
  if (!existing) {
    map.set(key, tla)
  } else if (existing !== tla) {
    map.set(key, 'AMBIGUOUS')
  }
}

export function buildDriverAliasIndex(extraDrivers: PodiumDriverInfo[] = []): DriverAliasIndex {
  const byTla = new Map<string, PodiumDriverInfo>()
  const allEntries: PodiumDriverInfo[] = []

  for (const d of BUILTIN_F1_2026_DRIVERS) {
    const norm = normalizeDriverEntry(d)
    if (norm) {
      byTla.set(norm.tla, norm)
      allEntries.push(norm)
    }
  }
  for (const raw of extraDrivers || []) {
    const norm = normalizeDriverEntry(raw)
    if (!norm) continue
    allEntries.push(norm)
    const prev = byTla.get(norm.tla)
    byTla.set(norm.tla, {
      tla: norm.tla,
      firstName: norm.firstName ?? prev?.firstName,
      lastName: norm.lastName ?? prev?.lastName,
      fullName: norm.fullName ?? prev?.fullName,
    })
  }

  const drivers = [...byTla.values()].sort((a, b) => a.tla.localeCompare(b.tla))
  const validTlas = new Set(drivers.map((d) => d.tla))
  const single = new Map<string, string | 'AMBIGUOUS'>()
  const fullNameMap = new Map<string, string | 'AMBIGUOUS'>()

  // Exact TLAs always take priority and are never ambiguous.
  for (const d of drivers) {
    single.set(normalizeToken(d.tla), d.tla)
  }

  const ignoredNameWords = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'de', 'van', 'von', 'da', 'di', 'la', 'le'])

  // Register aliases across BOTH built-in and extra driver entries so multi-word
  // DB names (e.g. "Andrea Kimi Antonelli") enrich rather than clobber "Antonelli" / "Kimi Antonelli".
  for (const d of allEntries) {
    for (const part of [d.lastName, d.firstName]) {
      if (!part) continue
      for (const word of normalizeToken(part).split(/\s+/)) {
        if (word.length < 2 || ignoredNameWords.has(word)) continue
        if (!validTlas.has(word.toUpperCase())) setAlias(single, word, d.tla)
      }
    }
    if (d.fullName) {
      const words = normalizeToken(d.fullName).split(/\s+/).filter(Boolean)
      for (const word of words) {
        if (word.length < 2 || ignoredNameWords.has(word)) continue
        if (!validTlas.has(word.toUpperCase())) setAlias(single, word, d.tla)
      }
      if (words.length >= 2) {
        setAlias(fullNameMap, words.join(' '), d.tla)
        if (words.length >= 3) {
          // Also support 2-word forms of 3-word names (e.g. "Kimi Antonelli" & "Andrea Antonelli")
          setAlias(fullNameMap, `${words[words.length - 2]} ${words[words.length - 1]}`, d.tla)
          setAlias(fullNameMap, `${words[0]} ${words[words.length - 1]}`, d.tla)
        }
      }
    }
    if (d.firstName && d.lastName) {
      const twoWord = `${normalizeToken(d.firstName)} ${normalizeToken(d.lastName)}`.replace(/\s+/g, ' ').trim()
      if (twoWord.includes(' ')) setAlias(fullNameMap, twoWord, d.tla)
    }
  }

  for (const [nick, tla] of Object.entries(BUILTIN_DRIVER_NICKNAMES)) {
    if (!validTlas.has(tla)) continue
    const key = normalizeToken(nick)
    if (validTlas.has(key.toUpperCase())) continue
    if (!single.has(key)) {
      single.set(key, tla)
    }
  }

  return { drivers, validTlas, single, fullNameMap }
}

interface RawToken {
  text: string
  start: number
  end: number
}

const COMMAND_PREFIX_RE = /^\s*!(?:podium|p)(?:[\s:,\-;/|]+)(.+)$/is
const PURE_ORDINAL_RE = /^(?:p?[123]|#[123]|->|=>|-|:)$/i
const ATTACHED_RANK_RE = /^(p?[123][.):\-]+|#[123][.):\-]*)(.+)$/i

export function parsePodiumPrediction(
  rawMessage: string,
  aliasIndex: DriverAliasIndex,
): ParsedPodiumPrediction | null {
  const sanitizedMessage = sanitizePodiumText(rawMessage)
  const cmdMatch = COMMAND_PREFIX_RE.exec(sanitizedMessage)
  if (!cmdMatch || cmdMatch[1] === undefined) return null

  const body = cmdMatch[1]
  const bodyOffset = sanitizedMessage.length - body.length

  const tokens: RawToken[] = []
  const scanRe = /[^\s,;/|()[\]\->=]+/g
  let m: RegExpExecArray | null
  while ((m = scanRe.exec(body)) !== null) {
    let text = m[0]
    let start = bodyOffset + m.index
    let end = start + text.length

    const leadMatch = /^[:.\-!?]+/.exec(text)
    if (leadMatch) {
      start += leadMatch[0].length
      text = text.slice(leadMatch[0].length)
    }
    const trailMatch = /[:.\-!?]+$/.exec(text)
    if (trailMatch) {
      end -= trailMatch[0].length
      text = text.slice(0, text.length - trailMatch[0].length)
    }
    if (!text) continue
    if (PURE_ORDINAL_RE.test(text)) continue

    const rankMatch = ATTACHED_RANK_RE.exec(text)
    if (rankMatch && rankMatch[1] && rankMatch[2]) {
      start += rankMatch[1].length
      text = rankMatch[2]
      const innerTrail = /[:.\-!?]+$/.exec(text)
      if (innerTrail) {
        end -= innerTrail[0].length
        text = text.slice(0, text.length - innerTrail[0].length)
      }
      if (!text || PURE_ORDINAL_RE.test(text)) continue
    }

    tokens.push({ text, start, end })
  }

  if (tokens.length < 3) return null

  const resolved: ParsedTokenSpan[] = []
  let i = 0
  while (i < tokens.length) {
    let matched = false

    for (const spanLen of [3, 2]) {
      if (i + spanLen <= tokens.length) {
        const phrase = tokens
          .slice(i, i + spanLen)
          .map((t) => normalizeToken(t.text))
          .join(' ')
        const fullTla = aliasIndex.fullNameMap.get(phrase)
        if (fullTla && fullTla !== 'AMBIGUOUS') {
          resolved.push({
            tla: fullTla,
            start: tokens[i]!.start,
            end: tokens[i + spanLen - 1]!.end,
          })
          i += spanLen
          matched = true
          break
        }
      }
    }
    if (matched) continue

    const tok = tokens[i]!
    const singleTla = aliasIndex.single.get(normalizeToken(tok.text))
    if (!singleTla || singleTla === 'AMBIGUOUS') {
      return null
    }
    resolved.push({ tla: singleTla, start: tok.start, end: tok.end })
    i += 1
  }

  if (resolved.length !== 3) return null
  const unique = new Set(resolved.map((r) => r.tla))
  if (unique.size !== 3) return null

  return {
    picks: [resolved[0]!.tla, resolved[1]!.tla, resolved[2]!.tla],
    spans: [resolved[0]!, resolved[1]!, resolved[2]!],
    sanitizedMessage,
  }
}

export function scorePodiumPicks(
  picks: readonly [string, string, string],
  actual: readonly [string, string, string],
): { score: number; exactCount: number; statuses: [PickAccuracy, PickAccuracy, PickAccuracy] } {
  const statuses: PickAccuracy[] = []
  let score = 0
  let exactCount = 0

  for (let i = 0; i < 3; i++) {
    const pick = picks[i]!
    if (pick === actual[i]) {
      statuses.push('hit')
      score += 3
      exactCount += 1
    } else if (actual.includes(pick)) {
      statuses.push('near')
      score += 1
    } else {
      statuses.push('miss')
    }
  }

  if (exactCount === 3) {
    score += 1
  }

  return {
    score,
    exactCount,
    statuses: [statuses[0]!, statuses[1]!, statuses[2]!],
  }
}

export function formatWibTime(epochMs: number): string {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(epochMs))
  return `${formatted} WIB`
}

export function formatHighlightedChat(
  rawMessage: string,
  picks: readonly [string, string, string],
  statuses: readonly [PickAccuracy, PickAccuracy, PickAccuracy],
  aliasIndex: DriverAliasIndex,
): string {
  const parsed = parsePodiumPrediction(rawMessage, aliasIndex)
  if (
    parsed &&
    parsed.picks[0] === picks[0] &&
    parsed.picks[1] === picks[1] &&
    parsed.picks[2] === picks[2]
  ) {
    const { spans, sanitizedMessage } = parsed
    const ordered = spans
      .map((span, idx) => ({ span, status: statuses[idx]! }))
      .sort((a, b) => a.span.start - b.span.start)
    const validOrder = ordered.every(
      (item, idx) =>
        item.span.start >= 0 &&
        item.span.end <= sanitizedMessage.length &&
        item.span.start < item.span.end &&
        (idx === 0 || ordered[idx - 1]!.span.end <= item.span.start),
    )
    if (validOrder) {
      let out = ''
      let cursor = 0
      for (const { span, status } of ordered) {
        out += sanitizedMessage.slice(cursor, span.start)
        out += `\uE002${status}\uE003${sanitizedMessage.slice(span.start, span.end)}\uE004`
        cursor = span.end
      }
      out += sanitizedMessage.slice(cursor)
      return out
    }
  }

  return picks.map((tla, i) => `[\uE002${statuses[i]}\uE003${tla}\uE004]`).join(' ')
}

export function formatPodiumOverlay(
  state: PodiumGameState,
  aliasIndex?: DriverAliasIndex,
): { text: string; eventState: PodiumOverlayState } {
  if (!state.overlayVisible || state.phase === 'IDLE') {
    return { text: '', eventState: 'HIDDEN' }
  }

  const count = Object.keys(state.participants).length

  if (state.phase === 'OPEN') {
    return {
      text: [
        '🏁 TEBAK PODIUM DIBUKA',
        'Ketik: !podium VER NOR ANT',
        `Peserta masuk: ${count}`,
      ].join('\n'),
      eventState: 'OPEN',
    }
  }

  if (state.phase === 'LOCKED') {
    return {
      text: [
        '🔒 TEBAK PODIUM DIKUNCI',
        `${count} tebakan terkunci · Good luck!`,
      ].join('\n'),
      eventState: 'LOCKED',
    }
  }

  const actual = state.actualPodium
  const actualLine = actual ? `Hasil: 1.${actual[0]}  2.${actual[1]}  3.${actual[2]}` : ''

  if (!state.winner) {
    return {
      text: [
        '🏁 TEBAK PODIUM SELESAI',
        'Belum ada yang tepat menebak podium kali ini',
        ...(actualLine ? [actualLine] : []),
      ].join('\n'),
      eventState: 'RESOLVED',
    }
  }

  const w = state.winner
  const index = aliasIndex ?? buildDriverAliasIndex(state.drivers)
  const authorClean = sanitizePodiumText(w.author).trim() || 'viewer'
  const authorDisplay = authorClean.startsWith('@') ? authorClean : `@${authorClean}`
  const highlighted = formatHighlightedChat(w.rawMessage, w.picks, w.statuses, index)

  return {
    text: [
      `🏆 PEMENANG TEBAK PODIUM · ${w.score}/10 pts`,
      `${authorDisplay} · ${formatWibTime(w.ts)}`,
      `"${highlighted}"`,
      ...(actualLine ? [actualLine] : []),
    ].join('\n'),
    eventState: 'RESOLVED',
  }
}

export function createIdlePodiumState(dismissedRaceIds: string[] = []): PodiumGameState {
  return {
    phase: 'IDLE',
    raceMeta: null,
    drivers: BUILTIN_F1_2026_DRIVERS.map((d) => ({ ...d })),
    openedAt: null,
    lockedAt: null,
    resolvedAt: null,
    overlayVisible: false,
    manualOverrideFlags: { locked: false, resolved: false, reset: false },
    dismissedRaceIds: dismissedRaceIds.slice(-MAX_DISMISSED_RACE_IDS),
    actualPodium: null,
    participants: {},
    winner: null,
    runnerUps: [],
  }
}

function isTuple3(v: unknown): v is [string, string, string] {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'string' && x.length > 0)
}

function normalizeChatPlatform(raw: unknown): ChatPlatform {
  if (raw === 'youtube') return 'youtube'
  if (raw === 'twitch') return 'twitch'
  return 'tiktok'
}

export function normalizePodiumState(raw: unknown): PodiumGameState {
  const base = createIdlePodiumState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const obj = raw as Record<string, unknown>

  const phase: PodiumPhase =
    obj.phase === 'OPEN' || obj.phase === 'LOCKED' || obj.phase === 'RESOLVED' ? obj.phase : 'IDLE'

  const rawMeta = obj.raceMeta
  let raceMeta: PodiumRaceMeta | null = null
  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    const m = rawMeta as Record<string, unknown>
    if (typeof m.raceId === 'string' && m.raceId.trim()) {
      raceMeta = {
        raceId: m.raceId.trim(),
        season: Number.isFinite(m.season) ? Number(m.season) : null,
        round: Number.isFinite(m.round) ? Number(m.round) : null,
        sessionName: typeof m.sessionName === 'string' ? m.sessionName : null,
        kind: m.kind === 'race' || m.kind === 'sprint' ? m.kind : null,
      }
    }
  }

  const drivers = Array.isArray(obj.drivers)
    ? obj.drivers
        .map((d) => normalizeDriverEntry(d as PodiumDriverInfo))
        .filter((d): d is PodiumDriverInfo => d !== null)
    : base.drivers

  const participants: Record<string, PodiumParticipant> = {}
  if (obj.participants && typeof obj.participants === 'object' && !Array.isArray(obj.participants)) {
    for (const [key, entry] of Object.entries(obj.participants as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const p = entry as Record<string, unknown>
      if (!isTuple3(p.picks)) continue
      const platform: ChatPlatform = normalizeChatPlatform(p.platform)
      const revisions: PodiumRevision[] = Array.isArray(p.revisions)
        ? p.revisions
            .filter((r): r is PodiumRevision => Boolean(r && typeof r === 'object' && isTuple3((r as PodiumRevision).picks)))
            .slice(-MAX_REVISIONS)
        : []
      participants[key] = {
        key,
        platform,
        author: sanitizePodiumText(String(p.author || 'viewer')),
        picks: [p.picks[0], p.picks[1], p.picks[2]],
        rawMessage: sanitizePodiumText(String(p.rawMessage || '')),
        ts: Number.isFinite(p.ts) ? Number(p.ts) : 0,
        seq: Number.isFinite(p.seq) ? Number(p.seq) : 0,
        revisions,
      }
    }
  }

  const rawFlags = obj.manualOverrideFlags
  const manualOverrideFlags: PodiumManualOverrideFlags =
    rawFlags && typeof rawFlags === 'object' && !Array.isArray(rawFlags)
      ? {
          locked: (rawFlags as PodiumManualOverrideFlags).locked === true,
          resolved: (rawFlags as PodiumManualOverrideFlags).resolved === true,
          reset: (rawFlags as PodiumManualOverrideFlags).reset === true,
        }
      : { locked: false, resolved: false, reset: false }

  const dismissedRaceIds = Array.isArray(obj.dismissedRaceIds)
    ? obj.dismissedRaceIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(-MAX_DISMISSED_RACE_IDS)
    : []

  const actualPodium = isTuple3(obj.actualPodium)
    ? [obj.actualPodium[0], obj.actualPodium[1], obj.actualPodium[2]] as [string, string, string]
    : null

  const sanitizeScored = (item: unknown): PodiumScoredParticipant | null => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const s = item as Record<string, unknown>
    if (!isTuple3(s.picks) || !isTuple3(s.statuses)) return null
    const platform: ChatPlatform = normalizeChatPlatform(s.platform)
    const revisions: PodiumRevision[] = Array.isArray(s.revisions)
      ? s.revisions
          .filter((r): r is PodiumRevision => Boolean(r && typeof r === 'object' && isTuple3((r as PodiumRevision).picks)))
          .map((r) => ({ ...r, rawMessage: sanitizePodiumText(String(r.rawMessage || '')) }))
          .slice(-MAX_REVISIONS)
      : []
    return {
      key: String(s.key || ''),
      platform,
      author: sanitizePodiumText(String(s.author || 'viewer')),
      picks: [s.picks[0], s.picks[1], s.picks[2]],
      rawMessage: sanitizePodiumText(String(s.rawMessage || '')),
      ts: Number.isFinite(s.ts) ? Number(s.ts) : 0,
      seq: Number.isFinite(s.seq) ? Number(s.seq) : 0,
      score: Number.isFinite(s.score) ? Number(s.score) : 0,
      exactCount: Number.isFinite(s.exactCount) ? Number(s.exactCount) : 0,
      statuses: [s.statuses[0] as PickAccuracy, s.statuses[1] as PickAccuracy, s.statuses[2] as PickAccuracy],
      revisions,
    }
  }

  const winner = sanitizeScored(obj.winner)
  const runnerUps = Array.isArray(obj.runnerUps)
    ? obj.runnerUps.map(sanitizeScored).filter((r): r is PodiumScoredParticipant => r !== null)
    : []

  return {
    phase,
    raceMeta,
    drivers: drivers.length > 0 ? drivers : base.drivers,
    openedAt: Number.isFinite(obj.openedAt) ? Number(obj.openedAt) : null,
    lockedAt: Number.isFinite(obj.lockedAt) ? Number(obj.lockedAt) : null,
    resolvedAt: Number.isFinite(obj.resolvedAt) ? Number(obj.resolvedAt) : null,
    overlayVisible: typeof obj.overlayVisible === 'boolean' ? obj.overlayVisible : phase !== 'IDLE',
    manualOverrideFlags,
    dismissedRaceIds,
    actualPodium,
    participants,
    winner,
    runnerUps,
  }
}

export interface OpenPodiumInput {
  raceId?: string
  season?: number | null
  round?: number | null
  sessionName?: string | null
  kind?: 'race' | 'sprint' | null
  drivers?: PodiumDriverInfo[]
  source?: PodiumMutationSource
}

function formatManualRaceId(nowMs: number): string {
  const iso = new Date(nowMs).toISOString()
  return `manual-${iso.slice(0, 10)}-${iso.slice(11, 19).replace(/:/g, '')}`
}

export function openPodiumSession(
  state: PodiumGameState,
  input: OpenPodiumInput,
  nowMs: number,
  extraDrivers: PodiumDriverInfo[] = [],
): { state: PodiumGameState; changed: boolean; ignored?: 'manual_override' } {
  const source: PodiumMutationSource = input.source === 'auto' ? 'auto' : 'manual'
  const requestedId = typeof input.raceId === 'string' && input.raceId.trim() ? input.raceId.trim() : ''

  if (source === 'auto') {
    if (!requestedId) return { state, changed: false }
    if (state.dismissedRaceIds.includes(requestedId)) {
      return { state, changed: false, ignored: 'manual_override' }
    }
    if (state.raceMeta?.raceId === requestedId) {
      if (state.manualOverrideFlags.locked || state.manualOverrideFlags.resolved || state.manualOverrideFlags.reset) {
        return { state, changed: false, ignored: 'manual_override' }
      }
      if (state.phase === 'OPEN' || state.phase === 'LOCKED' || state.phase === 'RESOLVED') {
        return { state, changed: false }
      }
    }
    // Host opened manually ("manual-...") before H-10m -> adopt raceMeta & drivers WITHOUT wiping participants!
    if (state.phase === 'OPEN') {
      if (state.raceMeta?.raceId.startsWith('manual-')) {
        const mergedIndex = buildDriverAliasIndex([...state.drivers, ...extraDrivers, ...(input.drivers || [])])
        return {
          state: {
            ...state,
            raceMeta: {
              raceId: requestedId,
              season: Number.isFinite(input.season) ? Number(input.season) : state.raceMeta.season,
              round: Number.isFinite(input.round) ? Number(input.round) : state.raceMeta.round,
              sessionName: typeof input.sessionName === 'string' && input.sessionName.trim()
                ? input.sessionName.trim()
                : state.raceMeta.sessionName,
              kind: input.kind === 'race' || input.kind === 'sprint' ? input.kind : state.raceMeta.kind,
            },
            drivers: mergedIndex.drivers,
          },
          changed: true,
        }
      }
      return { state, changed: false }
    }
    // Never overwrite or reopen a LOCKED session from auto-open
    if (state.phase === 'LOCKED') {
      return {
        state,
        changed: false,
        ...(state.manualOverrideFlags.locked ? { ignored: 'manual_override' as const } : {}),
      }
    }
  } else {
    // Manual open
    if (state.phase === 'OPEN' && (!requestedId || state.raceMeta?.raceId === requestedId)) {
      if (state.overlayVisible) return { state, changed: false }
      return { state: { ...state, overlayVisible: true }, changed: true }
    }
    if (state.phase === 'LOCKED' && (!requestedId || state.raceMeta?.raceId === requestedId)) {
      return {
        state: {
          ...state,
          phase: 'OPEN',
          overlayVisible: true,
          manualOverrideFlags: { ...state.manualOverrideFlags, locked: false },
        },
        changed: true,
      }
    }
  }

  const raceId = requestedId || formatManualRaceId(nowMs)
  const mergedIndex = buildDriverAliasIndex([...extraDrivers, ...(input.drivers || [])])
  const dismissedRaceIds = source === 'manual'
    ? state.dismissedRaceIds.filter((id) => id !== raceId)
    : state.dismissedRaceIds

  const nextState: PodiumGameState = {
    phase: 'OPEN',
    raceMeta: {
      raceId,
      season: Number.isFinite(input.season) ? Number(input.season) : null,
      round: Number.isFinite(input.round) ? Number(input.round) : null,
      sessionName: typeof input.sessionName === 'string' && input.sessionName.trim() ? input.sessionName.trim() : null,
      kind: input.kind === 'race' || input.kind === 'sprint' ? input.kind : null,
    },
    drivers: mergedIndex.drivers,
    openedAt: nowMs,
    lockedAt: null,
    resolvedAt: null,
    overlayVisible: true,
    manualOverrideFlags: { locked: false, resolved: false, reset: false },
    dismissedRaceIds,
    actualPodium: null,
    participants: {},
    winner: null,
    runnerUps: [],
  }

  return { state: nextState, changed: true }
}

export function ingestPodiumChat(
  state: PodiumGameState,
  event: Pick<ChatEvent, 'platform' | 'author' | 'message' | 'ts' | 'seq'>,
  aliasIndex?: DriverAliasIndex,
): { state: PodiumGameState; changed: boolean } {
  if (state.phase !== 'OPEN') return { state, changed: false }

  const index = aliasIndex ?? buildDriverAliasIndex(state.drivers)
  const cleanMessage = sanitizePodiumText(event.message)
  const parsed = parsePodiumPrediction(cleanMessage, index)
  if (!parsed) return { state, changed: false }

  const cleanAuthor = sanitizePodiumText(event.author).trim() || 'viewer'
  const key = `${event.platform}:${cleanAuthor.toLowerCase()}`
  const existing = state.participants[key]

  const revisions: PodiumRevision[] = existing
    ? [
        ...existing.revisions,
        {
          picks: existing.picks,
          rawMessage: existing.rawMessage,
          ts: existing.ts,
          seq: existing.seq,
        },
      ].slice(-MAX_REVISIONS)
    : []

  const nextParticipant: PodiumParticipant = {
    key,
    platform: event.platform,
    author: cleanAuthor,
    picks: parsed.picks,
    rawMessage: parsed.sanitizedMessage,
    ts: Number.isFinite(event.ts) ? Number(event.ts) : 0,
    seq: Number.isFinite(event.seq) ? Number(event.seq) : 0,
    revisions,
  }

  return {
    state: {
      ...state,
      participants: {
        ...state.participants,
        [key]: nextParticipant,
      },
    },
    changed: true,
  }
}

export function lockPodiumSession(
  state: PodiumGameState,
  input: { raceId?: string; source?: PodiumMutationSource },
  nowMs: number,
): { state: PodiumGameState; changed: boolean } {
  const source: PodiumMutationSource = input.source === 'auto' ? 'auto' : 'manual'
  const isManualRaceId = Boolean(state.raceMeta?.raceId.startsWith('manual-'))

  if (source === 'auto') {
    if (input.raceId && state.raceMeta?.raceId && !isManualRaceId && input.raceId !== state.raceMeta.raceId) {
      return { state, changed: false }
    }
    if (state.phase !== 'OPEN') {
      return { state, changed: false }
    }
  } else {
    if (state.phase !== 'OPEN') {
      return { state, changed: false }
    }
  }

  const nextMeta =
    source === 'auto' && isManualRaceId && input.raceId?.trim() && state.raceMeta
      ? { ...state.raceMeta, raceId: input.raceId.trim() }
      : state.raceMeta

  return {
    state: {
      ...state,
      raceMeta: nextMeta,
      phase: 'LOCKED',
      lockedAt: nowMs,
      overlayVisible: true,
      manualOverrideFlags: {
        ...state.manualOverrideFlags,
        locked: source === 'manual' ? true : state.manualOverrideFlags.locked,
      },
    },
    changed: true,
  }
}

export interface ResolvePodiumResult {
  ok: boolean
  error?: string
  state: PodiumGameState
  changed: boolean
  ignored?: 'manual_override'
  historyEntry?: PodiumHistoryRace
}

export function resolvePodiumSession(
  state: PodiumGameState,
  input: { actual: string[]; raceId?: string; source?: PodiumMutationSource },
  nowMs: number,
  aliasIndex?: DriverAliasIndex,
): ResolvePodiumResult {
  const index = aliasIndex ?? buildDriverAliasIndex(state.drivers)
  if (!Array.isArray(input.actual) || input.actual.length !== 3) {
    return { ok: false, error: 'Hasil podium harus berisi tepat 3 driver [P1, P2, P3]', state, changed: false }
  }

  const normalizedActual: string[] = []
  for (const raw of input.actual) {
    const clean = sanitizePodiumText(String(raw || '')).trim()
    const upper = clean.toUpperCase()
    const mapped = index.validTlas.has(upper)
      ? upper
      : index.single.get(normalizeToken(clean))
    if (!mapped || mapped === 'AMBIGUOUS') {
      return { ok: false, error: `Driver podium tidak dikenal: "${clean}"`, state, changed: false }
    }
    normalizedActual.push(mapped)
  }

  if (new Set(normalizedActual).size !== 3) {
    return { ok: false, error: 'Driver P1, P2, dan P3 harus berbeda', state, changed: false }
  }

  const actualTuple: [string, string, string] = [
    normalizedActual[0]!,
    normalizedActual[1]!,
    normalizedActual[2]!,
  ]
  const source: PodiumMutationSource = input.source === 'auto' ? 'auto' : 'manual'
  const isManualRaceId = Boolean(state.raceMeta?.raceId.startsWith('manual-'))

  if (source === 'auto') {
    if (state.phase === 'IDLE') {
      return { ok: true, state, changed: false }
    }
    if (input.raceId && state.raceMeta?.raceId && !isManualRaceId && input.raceId !== state.raceMeta.raceId) {
      return { ok: true, state, changed: false }
    }
    if (state.manualOverrideFlags.resolved) {
      return { ok: true, state, changed: false, ignored: 'manual_override' }
    }
    if (
      state.phase === 'RESOLVED' &&
      state.actualPodium &&
      state.actualPodium[0] === actualTuple[0] &&
      state.actualPodium[1] === actualTuple[1] &&
      state.actualPodium[2] === actualTuple[2]
    ) {
      return { ok: true, state, changed: false }
    }
  }

  const scored: PodiumScoredParticipant[] = Object.values(state.participants).map((p) => {
    const { score, exactCount, statuses } = scorePodiumPicks(p.picks, actualTuple)
    return {
      ...p,
      score,
      exactCount,
      statuses,
    }
  })

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.exactCount - a.exactCount ||
      a.ts - b.ts ||
      a.seq - b.seq,
  )

  const winner = scored[0] && scored[0].score > 0 ? scored[0] : null
  const runnerUps = winner ? scored.slice(1, 6) : scored.slice(0, 5)
  const requestedId = typeof input.raceId === 'string' && input.raceId.trim() ? input.raceId.trim() : ''
  const raceId = (isManualRaceId && requestedId)
    ? requestedId
    : (state.raceMeta?.raceId || requestedId || formatManualRaceId(nowMs))

  const nextState: PodiumGameState = {
    ...state,
    phase: 'RESOLVED',
    raceMeta: state.raceMeta
      ? { ...state.raceMeta, raceId }
      : {
          raceId,
          season: null,
          round: null,
          sessionName: null,
          kind: null,
        },
    lockedAt: state.lockedAt ?? nowMs,
    resolvedAt: nowMs,
    overlayVisible: true,
    actualPodium: actualTuple,
    winner,
    runnerUps,
    manualOverrideFlags: {
      ...state.manualOverrideFlags,
      resolved: source === 'manual' ? true : state.manualOverrideFlags.resolved,
    },
  }

  const historyEntry: PodiumHistoryRace = {
    raceId,
    season: nextState.raceMeta?.season ?? null,
    round: nextState.raceMeta?.round ?? null,
    sessionName: nextState.raceMeta?.sessionName ?? null,
    kind: nextState.raceMeta?.kind ?? null,
    resolvedAt: nowMs,
    actualPodium: actualTuple,
    winnerKey: winner ? winner.key : null,
    scores: scored.map((s) => ({
      key: s.key,
      platform: s.platform,
      author: s.author,
      picks: s.picks,
      score: s.score,
      exactCount: s.exactCount,
      ts: s.ts,
    })),
  }

  return {
    ok: true,
    state: nextState,
    changed: true,
    historyEntry,
  }
}

export function clearPodiumOverlay(state: PodiumGameState): { state: PodiumGameState; changed: boolean } {
  if (!state.overlayVisible) return { state, changed: false }
  return {
    state: {
      ...state,
      overlayVisible: false,
    },
    changed: true,
  }
}

export function resetPodiumSession(state: PodiumGameState): { state: PodiumGameState; changed: boolean } {
  const prevId = state.raceMeta?.raceId
  const dismissed = prevId
    ? [...state.dismissedRaceIds.filter((id) => id !== prevId), prevId].slice(-MAX_DISMISSED_RACE_IDS)
    : state.dismissedRaceIds
  const nextState = createIdlePodiumState(dismissed)
  return {
    state: nextState,
    changed: state.phase !== 'IDLE' || state.overlayVisible || Object.keys(state.participants).length > 0,
  }
}
