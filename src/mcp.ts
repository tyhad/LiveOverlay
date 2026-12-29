// Protect stdout strictly for JSON-RPC frames before any module can log.
const writeStdout = (chunk: string | Uint8Array) => process.stdout.write(chunk)
console.log = (...args: unknown[]) => console.error(...args)

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import {
  CollectionStore,
  extractReferencedAssetIds,
} from './collection-store'
import {
  ControlStateStore,
  collectSceneControlGroups,
  validateControlKey,
  validateControlName,
  validatePanelKey,
} from './control-state'
import { ChatArchiveManager } from './chat-archive'
import { loadPlatformConfigFile, savePlatformConfigFile, type PlatformConfigPatch } from './platform-config-store'
import { PodiumStore } from './podium-store'
import {
  createDefaultScene,
  normalizeScene,
  normalizeSceneId,
  writeFileAtomic,
  type SceneData,
} from './scene-store'
import {
  addElement,
  alignElements,
  deleteElements,
  duplicateElements,
  inspectScene,
  patchElements,
  reorderElement,
  setElementAnimation,
  setElementBinding,
  type AddElementInput,
  type AlignElementsInput,
  type ElementPatch,
} from './scene-ops'

// ─── Root & .env bootstrap ───────────────────────────────────────────────────

const ROOT_DIR = resolve(process.env.LIVEOVERLAY_ROOT || join(import.meta.dir, '..'))
process.chdir(ROOT_DIR)

function parseDotEnvFile(envPath: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(envPath)) return out
  try {
    const raw = readFileSync(envPath, 'utf-8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      let value = trimmed.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      out[key] = value
    }
  } catch {
    // Ignore malformed .env
  }
  return out
}

const rootEnv = parseDotEnvFile(join(ROOT_DIR, '.env'))

const ENV_HOST = rootEnv.HOST ?? process.env.HOST ?? '127.0.0.1'
const CONNECT_HOST = ENV_HOST === '0.0.0.0' || ENV_HOST === '::' ? '127.0.0.1' : ENV_HOST
const PORT = Number(rootEnv.PORT ?? process.env.PORT ?? 3000)
const BASE_URL = (process.env.LIVEOVERLAY_URL || `http://${CONNECT_HOST}:${PORT}`).replace(/\/+$/, '')
const SETTINGS_SECRET = process.env.LIVEOVERLAY_SECRET ?? rootEnv.SETTINGS_SECRET ?? process.env.SETTINGS_SECRET ?? ''
const F1_DB_PATH = rootEnv.F1_DB_PATH ?? process.env.F1_DB_PATH ?? '../F1GStats/f1gstats.sqlite'

const ASSET_DIRECTORY = 'public/uploads'
const CONTROL_STATE_FILE = 'control-state.json'
const PLATFORM_CONFIG_FILE = 'platform-config.json'
const F1_TEMPLATES_FILE = 'f1-text-templates.json'
const F1_RADIO_KEYWORDS_FILE = 'f1-radio-keywords.json'
const MAX_ASSET_SIZE = 10 * 1024 * 1024
const REDACTED_SECRET = '***REDACTED***'

const EXT_TO_MIME: Record<string, { mime: string; ext: string }> = {
  '.svg': { mime: 'image/svg+xml', ext: 'svg' },
  '.png': { mime: 'image/png', ext: 'png' },
  '.jpg': { mime: 'image/jpeg', ext: 'jpg' },
  '.jpeg': { mime: 'image/jpeg', ext: 'jpg' },
  '.webp': { mime: 'image/webp', ext: 'webp' },
  '.gif': { mime: 'image/gif', ext: 'gif' },
}

const DEFAULT_F1_TEMPLATES = {
  driverStandings: {
    abbrLine: '#{position} {driverAbbr} {teamAbbr} {points}pts',
    fullLine: '#{position} {driverName} ({teamName}) {points}pts | {wins} Wins, {podiums} Podiums, {dnfDns} DNF',
  },
  constructorStandings: {
    abbrLine: '#{position} {teamAbbr} {points}pts',
    fullLine: '#{position} {teamName} {points}pts | {wins} Wins, {podiums} Podiums, {dnfDns} DNF',
  },
  startingGrid: {
    line: 'P{position} {driverAbbr} {teamAbbr}',
  },
  schedule: {
    header: '{raceName} {countryFlag} — {circuitName}',
    sessionLine: '{sessionType}: {startTimeWib}',
  },
  separators: {
    multiline: '\n',
    marquee: ' • ',
  },
}

const F1_LOGO_TEAM_IDS = [
  'f1', 'ferrari', 'redbull', 'mclaren', 'mercedes', 'astonmartin',
  'alpine', 'williams', 'racingbulls', 'haas', 'audi', 'cadillac',
]

// ─── HTTP Client + Offline Fallback Helpers ──────────────────────────────────

class ServerOfflineError extends Error {
  constructor(cause?: unknown) {
    super(`LiveOverlay server tidak aktif di ${BASE_URL} — jalankan 'bun run dev' atau 'bun start' terlebih dahulu.`)
    this.name = 'ServerOfflineError'
    if (cause) (this as any).cause = cause
  }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra }
  if (SETTINGS_SECRET) {
    headers['Authorization'] = `Bearer ${SETTINGS_SECRET}`
  }
  return headers
}

async function apiFetch(
  method: string,
  path: string,
  options: { json?: unknown; formData?: FormData; rawResponse?: boolean } = {},
): Promise<any> {
  const headers = authHeaders(options.json !== undefined ? { 'Content-Type': 'application/json' } : {})
  let res: Response
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      body: options.formData ? options.formData : (options.json !== undefined ? JSON.stringify(options.json) : undefined),
    })
  } catch (err) {
    throw new ServerOfflineError(err)
  }

  if (options.rawResponse) {
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let msg = `HTTP ${res.status}`
      try {
        const parsed = JSON.parse(text)
        if (parsed?.message) msg = parsed.message
      } catch {
        if (text) msg = text.slice(0, 300)
      }
      throw new Error(msg)
    }
    return res
  }

  const text = await res.text()
  let parsed: any = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  if (!res.ok) {
    const msg = (parsed && typeof parsed === 'object' && parsed.message) ? parsed.message : `HTTP ${res.status}: ${text.slice(0, 300)}`
    throw new Error(msg)
  }
  return parsed
}

async function withOnlineOrOffline<T>(onlineFn: () => Promise<T>, offlineFn: () => Promise<T>): Promise<T> {
  try {
    return await onlineFn()
  } catch (err) {
    if (err instanceof ServerOfflineError) {
      return await offlineFn()
    }
    throw err
  }
}

function createOfflineControlStore(): ControlStateStore {
  return new ControlStateStore({
    load: async () => {
      const file = Bun.file(CONTROL_STATE_FILE)
      if (!(await file.exists())) return null
      return JSON.parse(await file.text())
    },
    save: async (state) => {
      await writeFileAtomic(CONTROL_STATE_FILE, JSON.stringify(state, null, 2))
    },
  })
}

function createOfflineCollectionStore(): CollectionStore {
  return new CollectionStore({
    collectionsDir: 'collections',
    legacyScenesFile: 'scenes.json',
    assetDir: ASSET_DIRECTORY,
    controlStateStore: createOfflineControlStore(),
  })
}

async function fetchActiveScenes(): Promise<{ scenes: SceneData[]; collection: { id: string; name: string } }> {
  return withOnlineOrOffline(
    async () => {
      const data = await apiFetch('GET', '/api/scenes')
      return {
        scenes: Array.isArray(data?.scenes) ? data.scenes : [],
        collection: data?.collection || { id: 'default', name: 'Default' },
      }
    },
    async () => {
      const store = createOfflineCollectionStore()
      const [scenes, active] = await Promise.all([store.getScenes(), store.getActiveMeta()])
      return { scenes, collection: { id: active.id, name: active.name } }
    },
  )
}

async function resolveTargetScene(sceneId?: string): Promise<SceneData> {
  if (!sceneId) {
    const { scenes } = await fetchActiveScenes()
    return scenes[0] || createDefaultScene()
  }
  return withOnlineOrOffline(
    async () => {
      return (await apiFetch('GET', `/api/scenes/${encodeURIComponent(sceneId)}`)) as SceneData
    },
    async () => {
      const store = createOfflineCollectionStore()
      const scene = await store.getById(sceneId)
      if (!scene) throw new Error(`Scene "${sceneId}" not found.`)
      return scene
    },
  )
}

async function saveSceneData(scene: SceneData, originalId?: string): Promise<SceneData> {
  return withOnlineOrOffline(
    async () => {
      const payload = await apiFetch('POST', '/api/scenes', {
        json: { scene, ...(originalId ? { originalId } : {}) },
      })
      return payload.data as SceneData
    },
    async () => {
      const store = createOfflineCollectionStore()
      return await store.save(scene, originalId)
    },
  )
}

async function deleteSceneData(sceneId: string): Promise<SceneData[]> {
  return withOnlineOrOffline(
    async () => {
      const payload = await apiFetch('DELETE', `/api/scenes/${encodeURIComponent(sceneId)}`)
      return payload.data as SceneData[]
    },
    async () => {
      const store = createOfflineCollectionStore()
      return await store.delete(sceneId)
    },
  )
}

async function listAssetsOffline() {
  try {
    const names = await readdir(ASSET_DIRECTORY)
    return names
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        id: name,
        name: name.replace(/^[a-f0-9-]+_/i, ''),
        url: `/uploads/${encodeURIComponent(name)}`,
      }))
  } catch {
    return []
  }
}

async function discoverF1LogosLocal(): Promise<Record<string, string>> {
  const logos: Record<string, string> = {}
  for (const teamId of F1_LOGO_TEAM_IDS) {
    for (const ext of ['png', 'webp', 'svg']) {
      const filename = `${teamId}.${ext}`
      if (await Bun.file(`public/f1-logos/${filename}`).exists()) {
        logos[teamId] = `/f1-logos/${filename}`
        break
      }
    }
  }
  return logos
}

function redactPlatformConfigPayload(payload: any): any {
  const cloned = structuredClone(payload)
  const yt = cloned?.configV2?.youtube || cloned?.youtube
  if (yt && typeof yt === 'object') {
    const hasKey = Boolean(yt.apiKey)
    yt.hasApiKey = hasKey
    yt.apiKey = hasKey ? REDACTED_SECRET : ''
  }
  return cloned
}

function sanitizePlatformPatch(args: Record<string, unknown>): PlatformConfigPatch {
  const patch: PlatformConfigPatch = {}
  if (args.tiktok && typeof args.tiktok === 'object') patch.tiktok = { ...(args.tiktok as any) }
  if (args.youtube && typeof args.youtube === 'object') {
    const yt = { ...(args.youtube as any) }
    if (yt.apiKey === undefined || yt.apiKey === REDACTED_SECRET) {
      delete yt.apiKey
    }
    delete yt.hasApiKey
    patch.youtube = yt
  }
  if (args.twitch && typeof args.twitch === 'object') patch.twitch = { ...(args.twitch as any) }
  if (args.stats && typeof args.stats === 'object') patch.stats = { ...(args.stats as any) }
  if (args.notif && typeof args.notif === 'object') patch.notif = { ...(args.notif as any) }
  if (args.chatFormat && typeof args.chatFormat === 'object') patch.chatFormat = { ...(args.chatFormat as any) }
  if (args.archive && typeof args.archive === 'object') patch.archive = { ...(args.archive as any) }
  return patch
}

function readOfflineF1Snapshot() {
  if (!existsSync(F1_DB_PATH)) {
    return { available: false, error: `F1GStats database not found at ${F1_DB_PATH}` }
  }
  let db: Database | null = null
  try {
    db = new Database(F1_DB_PATH, { readonly: true })
    const metaRows = db.query('SELECT key, value FROM meta').all() as { key: string; value: string }[]
    const meta = Object.fromEntries(metaRows.map((row) => [row.key, row.value]))
    const driverStandings = db.query(`
      SELECT position, driver_name as driverName, driver_abbr as driverAbbr, team_name as teamName,
             points, wins, podiums, dnf_dns as dnfDns
      FROM driver_standings ORDER BY position ASC
    `).all()
    const constructorStandings = db.query(`
      SELECT position, team_name as teamName, points, wins, podiums, dnf_dns as dnfDns
      FROM constructor_standings ORDER BY position ASC
    `).all()
    const sessions = db.query(`
      SELECT round, race_name as raceName, session_type as sessionType,
             start_time_utc as startTimeUtc, circuit_name as circuitName, country_flag as countryFlag,
             round_relation as roundRelation
      FROM sessions ORDER BY start_time_utc ASC
    `).all()
    return {
      available: true,
      mode: 'offline-sqlite',
      season: meta.season || null,
      lastFetchedAt: meta.last_fetched_at || null,
      sessions,
      driverStandings,
      constructorStandings,
    }
  } catch (err: any) {
    return { available: false, error: err?.message || 'Failed to read F1GStats SQLite database' }
  } finally {
    try { db?.close() } catch {}
  }
}

// ─── Tool Definitions (32 Specific Tools across 7 Domains) ───────────────────

interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const TOOL_DEFINITIONS: ToolDef[] = [
  // 1. Status & Collections
  {
    name: 'server_status',
    description: 'Check LiveOverlay backend status, active collection & scenes, TikTok/YouTube connector states, Tebak Podium phase, and F1GStats DB availability.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'collection_list',
    description: 'List all Scene Collections with scene count, active status, and updatedAt timestamp.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'collection_manage',
    description: 'Manage Scene Collections: create, duplicate, activate (switch), rename, delete, or move a scene between collections.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'duplicate', 'activate', 'rename', 'delete', 'move_scene'] },
        id: { type: 'string', description: 'Collection ID (source collection for move_scene, or target for activate/rename/delete).' },
        name: { type: 'string', description: 'Collection name (required for create/duplicate/rename).' },
        duplicateFromId: { type: 'string', description: 'Source collection ID when duplicating.' },
        activate: { type: 'boolean', description: 'Switch to the new collection immediately (for create/duplicate).' },
        cleanUnusedAssets: { type: 'boolean', description: 'When deleting a collection, also remove uploads unused by other collections.' },
        sceneId: { type: 'string', description: 'Scene ID to move (for move_scene).' },
        targetCollectionId: { type: 'string', description: 'Destination collection ID (for move_scene).' },
      },
    },
  },
  {
    name: 'collection_export',
    description: 'Export a Scene Collection (scenes, referenced uploads, and Control Panel slice) to a local .zip archive file.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Collection ID (defaults to active collection).' },
        outputPath: { type: 'string', description: 'Destination .zip path (defaults to ./exports/<collection>.zip).' },
      },
    },
  },
  {
    name: 'collection_import',
    description: 'Import a .zip collection archive or .json scenes export from a local file path.',
    inputSchema: {
      type: 'object',
      required: ['filePath'],
      properties: {
        filePath: { type: 'string', description: 'Path to local .zip or .json archive.' },
        activate: { type: 'boolean', description: 'Activate the imported collection immediately (default true).' },
        overwriteControlState: { type: 'boolean', description: 'Overwrite existing Control Panel keys instead of merging (default false).' },
      },
    },
  },

  // 2. Scenes & Canvas
  {
    name: 'scene_list',
    description: 'List all scenes in the active collection with canvas dimensions, element counts, and OBS overlay URLs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'scene_inspect',
    description: 'Inspect a scene concisely: canvas settings plus every layer summary (id, type, name, x/y/width/height, zIndex, parentId, style summary, active bindings, animation counts).',
    inputSchema: {
      type: 'object',
      properties: {
        sceneId: { type: 'string', description: 'Scene ID (defaults to first/active scene).' },
      },
    },
  },
  {
    name: 'scene_manage',
    description: 'Create, duplicate, rename, delete a scene, or update canvas dimensions/backgroundColor (width/height 100..7680).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'duplicate', 'rename', 'delete', 'set_canvas'] },
        sceneId: { type: 'string', description: 'Target scene ID (or source scene ID for duplicate).' },
        newId: { type: 'string', description: 'New scene ID slug (for create, duplicate, or rename).' },
        name: { type: 'string', description: 'Scene display name.' },
        width: { type: 'number', description: 'Canvas width in px (100..7680).' },
        height: { type: 'number', description: 'Canvas height in px (100..7680).' },
        backgroundColor: { type: 'string', description: 'Canvas CSS background color or "transparent".' },
      },
    },
  },

  // 3. Elements, Layout, Animations & Bindings
  {
    name: 'element_get',
    description: 'Get the full raw JSON definition of one or more elements in a scene.',
    inputSchema: {
      type: 'object',
      properties: {
        sceneId: { type: 'string', description: 'Scene ID (defaults to first scene).' },
        elementId: { type: 'string', description: 'Single element ID.' },
        elementIds: { type: 'array', items: { type: 'string' }, description: 'Multiple element IDs.' },
      },
    },
  },
  {
    name: 'element_add',
    description: 'Add a new text, shape, badge, or image element to a scene with smart defaults. Supports setting position, size, style, parentId (1-level), bindings, marquee/scroll, and animation.',
    inputSchema: {
      type: 'object',
      required: ['type'],
      properties: {
        sceneId: { type: 'string', description: 'Target scene ID (defaults to first scene).' },
        id: { type: 'string', description: 'Optional custom unique element ID.' },
        type: { type: 'string', enum: ['text', 'shape', 'badge', 'image'] },
        name: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        rotation: { type: 'number' },
        rotationX: { type: 'number' },
        rotationY: { type: 'number' },
        perspective: { type: 'number' },
        opacity: { type: 'number' },
        scale: { type: 'number' },
        zIndex: { type: 'number' },
        hidden: { type: 'boolean' },
        locked: { type: 'boolean' },
        src: { type: 'string', description: 'Asset URL for image elements (e.g. /uploads/... or /f1-logos/...).' },
        objectFit: { type: 'string', enum: ['contain', 'cover', 'fill', 'none', 'scale-down'] },
        parentId: { type: 'string', description: 'Optional top-level parent element ID (1-level grouping; x/y become relative to parent).' },
        text: { type: 'string', description: 'Shorthand for style.text on text/badge elements.' },
        style: { type: 'object', description: 'ElementStyle fields (fontFamily, fontSize, fontWeight, color, backgroundColor, gradient, borderRadius, borderWidth, borderColor, padding, shadow*, textShadow*, textAlign, verticalAlign, textTransform, letterSpacing).' },
        animation: { type: 'object' },
        textBinding: { type: 'object' },
        stateBinding: { type: 'object' },
        stateTargets: { type: 'object' },
        stateOrder: { type: 'array', items: { type: 'string' } },
        marquee: { type: 'object' },
        scroll: { type: 'object' },
      },
    },
  },
  {
    name: 'element_patch',
    description: 'Deep-merge partial updates onto one element (via elementId + fields) or multiple elements in a batch (via patches array). Preserves unspecified fields and automatically adjusts coordinates on reparent unless x/y are explicitly given.',
    inputSchema: {
      type: 'object',
      properties: {
        sceneId: { type: 'string', description: 'Target scene ID (defaults to first scene).' },
        elementId: { type: 'string', description: 'Single element ID to patch (alternative to patches array).' },
        patch: { type: 'object', description: 'Fields to patch on elementId (x, y, width, height, rotation, rotationX, rotationY, perspective, opacity, scale, zIndex, hidden, locked, parentId, src, objectFit, text, style, marquee, scroll). Pass null to clear an optional field.' },
        patches: {
          type: 'array',
          description: 'Batch patches: array of objects each with "id" plus any fields to update.',
          items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        },
        preserveVisualPositionOnReparent: { type: 'boolean', description: 'Keep visual canvas position when changing parentId without explicit x/y (default true).' },
      },
    },
  },
  {
    name: 'element_align',
    description: 'Align and/or distribute one or more elements precisely relative to the canvas, their shared parent, or selection bounds.',
    inputSchema: {
      type: 'object',
      required: ['elementIds'],
      properties: {
        sceneId: { type: 'string', description: 'Target scene ID (defaults to first scene).' },
        elementIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        align: { type: 'string', enum: ['left', 'center-h', 'right', 'top', 'center-v', 'bottom'] },
        relativeTo: { type: 'string', enum: ['canvas', 'parent', 'selection'] },
        distribute: { type: 'string', enum: ['horizontal', 'vertical'] },
        gap: { type: 'number', description: 'Optional fixed pixel gap when distributing/stacking elements.' },
        ignoreLock: { type: 'boolean', description: 'Allow moving locked layers (default false).' },
      },
    },
  },
  {
    name: 'element_reorder',
    description: 'Change a layer z-order (front, back, forward, backward, or explicit 1-based zIndex) and renumber cleanly.',
    inputSchema: {
      type: 'object',
      required: ['elementId', 'action'],
      properties: {
        sceneId: { type: 'string' },
        elementId: { type: 'string' },
        action: { type: 'string', enum: ['front', 'back', 'forward', 'backward', 'set'] },
        zIndex: { type: 'number', description: '1-based target layer position when action="set".' },
      },
    },
  },
  {
    name: 'element_duplicate',
    description: 'Duplicate one or more elements with optional pixel offset.',
    inputSchema: {
      type: 'object',
      required: ['elementIds'],
      properties: {
        sceneId: { type: 'string' },
        elementIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        offsetX: { type: 'number', description: 'Horizontal offset in px (default 30).' },
        offsetY: { type: 'number', description: 'Vertical offset in px (default 30).' },
      },
    },
  },
  {
    name: 'element_delete',
    description: 'Delete one or more elements (respects locked unless force=true; safely unparents surviving children without visual jump).',
    inputSchema: {
      type: 'object',
      required: ['elementIds'],
      properties: {
        sceneId: { type: 'string' },
        elementIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        force: { type: 'boolean', description: 'Allow deleting locked elements (default false).' },
      },
    },
  },
  {
    name: 'element_set_binding',
    description: 'Set or clear textBinding, stateBinding, stateTargets, and stateOrder on an element (pass null to clear any field).',
    inputSchema: {
      type: 'object',
      required: ['elementId'],
      properties: {
        sceneId: { type: 'string' },
        elementId: { type: 'string' },
        textBinding: { type: ['object', 'null'], description: 'TextBinding (source: counter|eventState|timer|text|clock|platform|f1data|chat).' },
        stateBinding: { type: ['object', 'null'], description: 'StateBinding (source: counter|eventState|chatNotif|joinNotif, group?, fallbackState?).' },
        stateTargets: { type: ['object', 'null'], description: 'Map of stateName -> { x?, y?, opacity?, scale?, rotation?, rotationX?, rotationY?, perspective?, _visible?, _direction? }.' },
        stateOrder: { type: ['array', 'null'], items: { type: 'string' } },
      },
    },
  },
  {
    name: 'element_set_animation',
    description: 'Set or clear animation.enter (sequence of from/to/delay steps + loop) and/or animation.transition (sequence of to/delay steps referencing properties).',
    inputSchema: {
      type: 'object',
      required: ['elementId'],
      properties: {
        sceneId: { type: 'string' },
        elementId: { type: 'string' },
        enter: {
          type: ['object', 'null'],
          properties: {
            loop: { type: 'boolean' },
            sequence: { type: 'array', items: { type: 'object' } },
          },
        },
        transition: {
          type: ['object', 'null'],
          properties: {
            sequence: { type: 'array', items: { type: 'object' } },
          },
        },
      },
    },
  },

  // 4. Assets
  {
    name: 'asset_list',
    description: 'List all uploaded image/SVG assets in /uploads.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'asset_upload',
    description: 'Upload a local SVG/PNG/JPEG/WEBP/GIF file (<=10MB) into LiveOverlay /uploads, and optionally place it onto a scene as an image element.',
    inputSchema: {
      type: 'object',
      required: ['filePath'],
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative path to the local image/SVG file.' },
        addToSceneId: { type: 'string', description: 'Optional scene ID to immediately create an image layer using this asset.' },
        name: { type: 'string', description: 'Optional layer name if addToSceneId is set.' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
    },
  },
  {
    name: 'asset_delete',
    description: 'Delete an uploaded asset by ID. Checks all Scene Collections first and blocks deletion if referenced unless force=true.',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string' },
        force: { type: 'boolean', description: 'Force delete even if referenced by scenes (default false).' },
      },
    },
  },

  // 5. Control Panel (/control)
  {
    name: 'control_get_state',
    description: 'Read current Control Panel state (counters, eventStates, timers, texts, textOverrides, hiddenControls, collapsedPanels, panelOrder) plus control groups referenced by active scenes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'control_counter',
    description: 'Control a Counter group: set, inc, dec, or reset.',
    inputSchema: {
      type: 'object',
      required: ['action', 'name'],
      properties: {
        action: { type: 'string', enum: ['set', 'inc', 'dec', 'reset'] },
        name: { type: 'string', description: 'Counter group name.' },
        value: { type: 'number', description: 'Numeric value (required when action="set").' },
      },
    },
  },
  {
    name: 'control_event_state',
    description: 'Control an Event State group: set active value, add_option, remove_option, set_color (hex #rrggbb or empty to clear), or set_obs_scene (OBS scene name or empty to clear).',
    inputSchema: {
      type: 'object',
      required: ['action', 'group'],
      properties: {
        action: { type: 'string', enum: ['set', 'add_option', 'remove_option', 'set_color', 'set_obs_scene'] },
        group: { type: 'string' },
        value: { type: 'string', description: 'Active state value (for action="set").' },
        option: { type: 'string', description: 'Option name (for add_option, remove_option, set_color, set_obs_scene).' },
        color: { type: 'string', description: 'Hex color (e.g. #e10600) or empty string to clear (for set_color).' },
        sceneName: { type: 'string', description: 'OBS scene name to map to this option, or empty string to clear (for set_obs_scene).' },
      },
    },
  },
  {
    name: 'control_timer',
    description: 'Control a Timer group: start, pause, reset, or configure (countdown/countup, durationMs, continueBelowZero).',
    inputSchema: {
      type: 'object',
      required: ['action', 'name'],
      properties: {
        action: { type: 'string', enum: ['start', 'pause', 'reset', 'configure'] },
        name: { type: 'string' },
        mode: { type: 'string', enum: ['countdown', 'countup'] },
        durationMs: { type: 'number' },
        restart: { type: 'boolean', description: 'Restart timer from 0 when action="start".' },
        continueBelowZero: { type: 'boolean', description: 'For countdown timers when action="configure".' },
      },
    },
  },
  {
    name: 'control_text_and_panel',
    description: 'Set a Control Panel Text group value, set/clear prefix/suffix text overrides, hide/show a control, collapse a panel, or set panelOrder.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['set_text', 'set_override', 'clear_override', 'set_hidden', 'set_collapsed', 'set_panel_order'] },
        name: { type: 'string', description: 'Text group name (for set_text).' },
        key: { type: 'string', description: 'Control or panel key like "counter:Score", "text:Ticker", or "panel:chatReview".' },
        value: { type: 'string', description: 'Text content (for set_text).' },
        prefix: { type: 'string' },
        suffix: { type: 'string' },
        hidden: { type: 'boolean' },
        collapsed: { type: 'boolean' },
        order: { type: 'array', items: { type: 'string' }, description: 'Ordered list of panel keys (for set_panel_order).' },
      },
    },
  },

  // 6. Chat, Connectors & Archive
  {
    name: 'platform_connector',
    description: 'Read status/config of TikTok, YouTube (InnerTube anonymous default + optional Data API v3 fallback), & Twitch (anonymous IRC) connectors (with YouTube API key redacted) or apply partial config updates.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'configure'] },
        tiktok: { type: 'object', properties: { enabled: { type: 'boolean' }, username: { type: 'string' } } },
        youtube: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            mode: { type: 'string', enum: ['innertube', 'api'] },
            target: { type: 'string' },
            apiKey: { type: 'string' },
            videoId: { type: 'string' },
            channelId: { type: 'string' },
            apiPollIntervalMs: { type: 'number' },
            autoFallbackToApi: { type: 'boolean' },
          },
        },
        twitch: { type: 'object', properties: { enabled: { type: 'boolean' }, channel: { type: 'string' } } },
        stats: { type: 'object', properties: { pollIntervalMs: { type: 'number' } } },
        notif: { type: 'object', properties: { displayMs: { type: 'number' }, gapMs: { type: 'number' }, maxQueue: { type: 'number' } } },
        chatFormat: {
          type: 'object',
          properties: {
            tiktokTag: { type: 'string' },
            youtubeTag: { type: 'string' },
            twitchTag: { type: 'string' },
            hidePlatformTags: { type: 'boolean' },
          },
        },
        archive: { type: 'object', properties: { enabled: { type: 'boolean' } } },
      },
    },
  },
  {
    name: 'chat_inject_test',
    description: 'Inject a synthetic dev chat, !command F1 Team Radio message, follower, join, or topViewers event into the running LiveOverlay server for live layout/animation testing.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['chat', 'follower', 'join', 'topViewers'], description: 'Event kind (default "chat").' },
        eventKind: { type: 'string', enum: ['chat', 'superchat', 'sticker', 'membership', 'gift', 'bits', 'raid', 'announcement'] },
        platform: { type: 'string', enum: ['tiktok', 'youtube', 'twitch'], description: 'Platform (default "tiktok").' },
        author: { type: 'string' },
        authorColor: { type: 'string' },
        message: { type: 'string', description: 'Message text (required when kind="chat"). Supports F1 commands like "!12 keren anto" or "!ferrari gas!".' },
        avatar: { type: 'string' },
        badges: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, label: { type: 'string' }, iconUrl: { type: 'string' } } } },
        runs: { type: 'array', items: { type: 'object' } },
        highlight: { type: 'object' },
        topViewers: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'chat_notif_review',
    description: 'Inspect the current Chat Notification snapshot or step Chat Review (up = older, down = newer, latest = resume live).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'step'] },
        direction: { type: 'string', enum: ['up', 'down', 'latest'], description: 'Required when action="step".' },
      },
    },
  },
  {
    name: 'chat_archive',
    description: 'Manage Chat Archive sessions and export transcripts (SRT, VTT, CSV, JSON).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'start_session', 'end_session', 'delete_session', 'get_chats', 'align', 'export'] },
        sessionId: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        chatSeq: { type: 'number', description: 'Chat sequence number for alignment.' },
        videoTime: { type: 'string', description: 'Video timestamp (e.g. "00:12:34") for alignment.' },
        format: { type: 'string', enum: ['srt', 'vtt', 'csv', 'json'] },
        mode: { type: 'string', enum: ['stack', 'single'] },
        lines: { type: 'number' },
        ttl: { type: 'number' },
        tags: { type: 'boolean' },
        outputPath: { type: 'string', description: 'Optional local file path to save exported content.' },
      },
    },
  },

  // 7. F1GStats & Tebak Podium
  {
    name: 'f1_data_get',
    description: 'Read F1GStats snapshot (season, scheduleText, driverStandingsText, constructorStandingsText, startingGridText, raw standings) plus available F1 team logos.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'f1_config_manage',
    description: 'Read, update, or reset f1-text-templates.json (F1 text formats) or f1-radio-keywords.json (custom F1 Team Radio driver/team keywords). Auto-reloaded by the live server via mtime.',
    inputSchema: {
      type: 'object',
      required: ['target', 'action'],
      properties: {
        target: { type: 'string', enum: ['templates', 'radio_keywords'] },
        action: { type: 'string', enum: ['get', 'set', 'reset'] },
        data: { type: 'object', description: 'JSON object to write when action="set".' },
      },
    },
  },
  {
    name: 'podium_manage',
    description: 'Inspect or control Tebak Podium F1 prediction game: state, history, open, lock, resolve (actual P1-P3), clear, or reset.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['state', 'history', 'open', 'lock', 'resolve', 'clear', 'reset'] },
        raceId: { type: 'string' },
        season: { type: 'number' },
        round: { type: 'number' },
        sessionName: { type: 'string' },
        kind: { type: 'string', enum: ['race', 'sprint'] },
        drivers: { type: 'array', items: { type: 'object' } },
        actual: { type: 'array', items: { type: 'string' }, description: 'Actual podium [P1, P2, P3] driver codes/names (required for resolve).' },
        source: { type: 'string', enum: ['auto', 'manual'] },
      },
    },
  },
]

// ─── Tool Handlers ───────────────────────────────────────────────────────────

async function handleToolCall(name: string, rawArgs: unknown): Promise<unknown> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, any>

  switch (name) {
    // ── 1. Status & Collections ─────────────────────────────────────────────
    case 'server_status': {
      let online = false
      let health: any = null
      try {
        health = await apiFetch('GET', '/api/health')
        online = true
      } catch (err) {
        if (!(err instanceof ServerOfflineError)) throw err
      }

      if (online) {
        const [collections, scenesData, connector, podium, f1] = await Promise.all([
          apiFetch('GET', '/api/collections').catch(() => null),
          apiFetch('GET', '/api/scenes').catch(() => null),
          apiFetch('GET', '/api/platform-connector').catch(() => null),
          apiFetch('GET', '/api/podium/state').catch(() => null),
          apiFetch('GET', '/api/f1-data').catch(() => null),
        ])
        return {
          online: true,
          baseUrl: BASE_URL,
          rootDir: ROOT_DIR,
          health,
          activeCollection: scenesData?.collection || null,
          collectionCount: collections?.collections?.length ?? 0,
          scenes: (scenesData?.scenes || []).map((s: SceneData) => ({
            id: s.id,
            name: s.name,
            canvas: s.canvas,
            elementCount: s.elements?.length || 0,
            overlayUrl: `${BASE_URL}/overlay.html?scene=${encodeURIComponent(s.id)}`,
          })),
          connectors: connector?.statusV2 || null,
          podium: podium ? { phase: podium.phase, count: podium.count, overlayVisible: podium.overlayVisible } : null,
          f1Data: f1 ? { available: f1.available, season: f1.season, lastFetchedAt: f1.lastFetchedAt, error: f1.error } : null,
        }
      }

      const store = createOfflineCollectionStore()
      const [colList, scenes, activeMeta] = await Promise.all([store.list(), store.getScenes(), store.getActiveMeta()])
      const f1 = readOfflineF1Snapshot()
      return {
        online: false,
        baseUrl: BASE_URL,
        rootDir: ROOT_DIR,
        note: 'Server offline; layout/collection/control/F1 config tools will use offline disk fallback. Start with "bun run dev" for live overlay preview, connectors, chat inject, and podium mutations.',
        activeCollection: activeMeta,
        collectionCount: colList.collections.length,
        scenes: scenes.map((s) => ({
          id: s.id,
          name: s.name,
          canvas: s.canvas,
          elementCount: s.elements?.length || 0,
        })),
        f1Data: { available: f1.available, season: (f1 as any).season || null },
      }
    }

    case 'collection_list': {
      return withOnlineOrOffline(
        () => apiFetch('GET', '/api/collections'),
        () => createOfflineCollectionStore().list(),
      )
    }

    case 'collection_manage': {
      const action = String(args.action || '')
      if (action === 'create' || action === 'duplicate') {
        const colName = String(args.name || '').trim()
        if (!colName) throw new Error('"name" is required for create/duplicate.')
        const duplicateFromId = action === 'duplicate' ? String(args.duplicateFromId || args.id || '').trim() : (args.duplicateFromId ? String(args.duplicateFromId) : undefined)
        if (action === 'duplicate' && !duplicateFromId) throw new Error('"duplicateFromId" (or "id") is required for duplicate.')
        const activate = Boolean(args.activate)
        return withOnlineOrOffline(
          () => apiFetch('POST', '/api/collections', { json: { name: colName, ...(duplicateFromId ? { duplicateFromId } : {}), activate } }),
          async () => {
            const store = createOfflineCollectionStore()
            const collection = await store.create(colName, { duplicateFromId, activate })
            const active = await store.getActiveMeta()
            return { success: true, collection, activeId: active.id }
          },
        )
      }
      if (action === 'activate') {
        const id = String(args.id || '').trim()
        if (!id) throw new Error('"id" is required for activate.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/collections/${encodeURIComponent(id)}/activate`),
          async () => ({ success: true, collection: await createOfflineCollectionStore().activate(id) }),
        )
      }
      if (action === 'rename') {
        const id = String(args.id || '').trim()
        const colName = String(args.name || '').trim()
        if (!id || !colName) throw new Error('"id" and "name" are required for rename.')
        return withOnlineOrOffline(
          () => apiFetch('PATCH', `/api/collections/${encodeURIComponent(id)}`, { json: { name: colName } }),
          async () => ({ success: true, collection: await createOfflineCollectionStore().rename(id, colName) }),
        )
      }
      if (action === 'delete') {
        const id = String(args.id || '').trim()
        if (!id) throw new Error('"id" is required for delete.')
        const cleanUnusedAssets = Boolean(args.cleanUnusedAssets)
        return withOnlineOrOffline(
          () => apiFetch('DELETE', `/api/collections/${encodeURIComponent(id)}?cleanUnusedAssets=${cleanUnusedAssets ? '1' : '0'}`),
          async () => ({ success: true, ...(await createOfflineCollectionStore().deleteCollection(id, { cleanUnusedAssets })) }),
        )
      }
      if (action === 'move_scene') {
        const fromId = String(args.id || '').trim()
        const sceneId = String(args.sceneId || '').trim()
        const targetCollectionId = String(args.targetCollectionId || '').trim()
        if (!fromId || !sceneId || !targetCollectionId) {
          throw new Error('"id" (source collection), "sceneId", and "targetCollectionId" are required for move_scene.')
        }
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/collections/${encodeURIComponent(fromId)}/move-scene`, { json: { sceneId, targetCollectionId } }),
          async () => {
            const res = await createOfflineCollectionStore().moveScene(fromId, sceneId, targetCollectionId)
            return { success: true, scene: res.scene }
          },
        )
      }
      throw new Error(`Unknown collection_manage action "${action}".`)
    }

    case 'collection_export': {
      const colList = await withOnlineOrOffline(
        () => apiFetch('GET', '/api/collections'),
        () => createOfflineCollectionStore().list(),
      )
      const targetId = String(args.id || colList.activeId || 'default')
      const exported = await withOnlineOrOffline<{ filename: string; bytes: Uint8Array; manifest?: unknown }>(
        async () => {
          const res = (await apiFetch('GET', `/api/collections/${encodeURIComponent(targetId)}/export`, { rawResponse: true })) as Response
          const bytes = new Uint8Array(await res.arrayBuffer())
          const disp = res.headers.get('Content-Disposition') || ''
          const match = disp.match(/filename="?([^"]+)"?/i)
          return { filename: match?.[1] || `${targetId}.zip`, bytes }
        },
        async () => {
          const res = await createOfflineCollectionStore().exportArchive(targetId)
          return { filename: res.filename, bytes: res.bytes, manifest: res.manifest }
        },
      )
      const outputPath = resolve(args.outputPath ? String(args.outputPath) : join(ROOT_DIR, 'exports', exported.filename))
      await mkdir(dirname(outputPath), { recursive: true })
      await Bun.write(outputPath, exported.bytes)
      return {
        success: true,
        collectionId: targetId,
        outputPath,
        bytes: exported.bytes.byteLength,
        ...(exported.manifest ? { manifest: exported.manifest } : {}),
      }
    }

    case 'collection_import': {
      const filePath = resolve(String(args.filePath || ''))
      const file = Bun.file(filePath)
      if (!(await file.exists())) throw new Error(`File not found: ${filePath}`)
      const bytes = new Uint8Array(await file.arrayBuffer())
      const originalFilename = basename(filePath)
      const activate = args.activate !== false
      const overwriteControlState = Boolean(args.overwriteControlState)

      return withOnlineOrOffline(
        async () => {
          const formData = new FormData()
          formData.append('file', new File([bytes], originalFilename, { type: originalFilename.endsWith('.json') ? 'application/json' : 'application/zip' }))
          if (overwriteControlState) formData.append('overwriteControlState', 'true')
          const result = await apiFetch('POST', '/api/collections/import', { formData })
          return result
        },
        async () => {
          const result = await createOfflineCollectionStore().importArchive(bytes, {
            originalFilename,
            activate,
            overwriteControlState,
          })
          return { success: true, ...result }
        },
      )
    }

    // ── 2. Scenes & Canvas ──────────────────────────────────────────────────
    case 'scene_list': {
      const { scenes, collection } = await fetchActiveScenes()
      return {
        collection,
        scenes: scenes.map((s) => ({
          id: s.id,
          name: s.name,
          canvas: s.canvas,
          elementCount: s.elements?.length || 0,
          overlayUrl: `${BASE_URL}/overlay.html?scene=${encodeURIComponent(s.id)}`,
        })),
      }
    }

    case 'scene_inspect': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      return inspectScene(scene)
    }

    case 'scene_manage': {
      const action = String(args.action || '')
      if (action === 'create') {
        const sceneName = String(args.name || 'New Scene').trim() || 'New Scene'
        const sceneId = normalizeSceneId(String(args.newId || args.sceneId || sceneName), 'scene-new')
        const width = args.width !== undefined ? Number(args.width) : 1920
        const height = args.height !== undefined ? Number(args.height) : 1080
        if (!Number.isFinite(width) || width < 100 || width > 7680 || !Number.isFinite(height) || height < 100 || height > 7680) {
          throw new Error('Canvas width and height must be between 100 and 7680.')
        }
        const created = normalizeScene({
          id: sceneId,
          name: sceneName,
          canvas: {
            width: Math.round(width),
            height: Math.round(height),
            backgroundColor: args.backgroundColor ? String(args.backgroundColor) : 'transparent',
          },
          elements: [],
        })
        const saved = await saveSceneData(created)
        return { success: true, scene: inspectScene(saved) }
      }
      if (action === 'duplicate') {
        const source = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
        const nextName = String(args.name || `${source.name} Copy`).trim()
        const nextId = normalizeSceneId(String(args.newId || `${source.id}-copy`), `${source.id}-copy`)
        const copy: SceneData = normalizeScene({
          ...structuredClone(source),
          id: nextId,
          name: nextName,
        })
        const saved = await saveSceneData(copy)
        return { success: true, scene: inspectScene(saved) }
      }
      if (action === 'rename') {
        const current = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
        const nextName = args.name ? String(args.name).trim() : current.name
        const nextId = args.newId ? normalizeSceneId(String(args.newId), current.id) : current.id
        const updated: SceneData = { ...current, id: nextId, name: nextName }
        const saved = await saveSceneData(updated, current.id)
        return { success: true, scene: inspectScene(saved) }
      }
      if (action === 'set_canvas') {
        const current = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
        const width = args.width !== undefined ? Number(args.width) : current.canvas.width
        const height = args.height !== undefined ? Number(args.height) : current.canvas.height
        if (!Number.isFinite(width) || width < 100 || width > 7680 || !Number.isFinite(height) || height < 100 || height > 7680) {
          throw new Error('Canvas width and height must be between 100 and 7680.')
        }
        const updated: SceneData = {
          ...current,
          canvas: {
            width: Math.round(width),
            height: Math.round(height),
            backgroundColor: args.backgroundColor !== undefined ? String(args.backgroundColor) : (current.canvas.backgroundColor || 'transparent'),
          },
        }
        const saved = await saveSceneData(updated, current.id)
        return { success: true, canvas: saved.canvas, sceneId: saved.id }
      }
      if (action === 'delete') {
        const sceneId = String(args.sceneId || '').trim()
        if (!sceneId) throw new Error('"sceneId" is required for delete.')
        const remaining = await deleteSceneData(sceneId)
        return { success: true, deletedId: sceneId, remainingSceneIds: remaining.map((s) => s.id) }
      }
      throw new Error(`Unknown scene_manage action "${action}".`)
    }

    // ── 3. Elements, Layout, Animations & Bindings ──────────────────────────
    case 'element_get': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const ids: string[] = []
      if (typeof args.elementId === 'string' && args.elementId.trim()) ids.push(args.elementId.trim())
      if (Array.isArray(args.elementIds)) {
        for (const id of args.elementIds) {
          if (typeof id === 'string' && id.trim() && !ids.includes(id.trim())) ids.push(id.trim())
        }
      }
      if (ids.length === 0) throw new Error('Provide "elementId" or "elementIds".')
      const elements = ids.map((id) => {
        const found = scene.elements.find((el) => el.id === id)
        if (!found) throw new Error(`Element "${id}" not found in scene "${scene.id}".`)
        return found
      })
      return ids.length === 1 ? { sceneId: scene.id, element: elements[0] } : { sceneId: scene.id, elements }
    }

    case 'element_add': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const { sceneId: _drop, ...input } = args
      const res = addElement(scene, input as AddElementInput)
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, element: res.element }
    }

    case 'element_patch': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      let patches: ElementPatch[] = []
      if (Array.isArray(args.patches)) {
        patches = args.patches as ElementPatch[]
      } else if (typeof args.elementId === 'string' && args.elementId.trim()) {
        const p = (args.patch && typeof args.patch === 'object') ? args.patch : {}
        patches = [{ id: args.elementId.trim(), ...p }]
      } else {
        throw new Error('Provide either ("elementId" + "patch") or "patches" array.')
      }
      const res = patchElements(scene, patches, {
        preserveVisualPositionOnReparent: args.preserveVisualPositionOnReparent !== false,
      })
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, updatedCount: res.updated.length, updated: res.updated }
    }

    case 'element_align': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const res = alignElements(scene, args as AlignElementsInput)
      await saveSceneData(res.scene, scene.id)
      return {
        success: true,
        sceneId: res.scene.id,
        updated: res.updated.map((el) => ({ id: el.id, x: el.x, y: el.y, width: el.width, height: el.height })),
      }
    }

    case 'element_reorder': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const elementId = String(args.elementId || '').trim()
      if (!elementId) throw new Error('"elementId" is required.')
      const updated = reorderElement(scene, elementId, args.action, args.zIndex)
      await saveSceneData(updated, scene.id)
      return {
        success: true,
        sceneId: updated.id,
        order: updated.elements.map((el) => ({ id: el.id, name: el.name, zIndex: el.zIndex })),
      }
    }

    case 'element_duplicate': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const res = duplicateElements(
        scene,
        args.elementIds,
        args.offsetX !== undefined ? Number(args.offsetX) : 30,
        args.offsetY !== undefined ? Number(args.offsetY) : 30,
      )
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, created: res.created }
    }

    case 'element_delete': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const res = deleteElements(scene, args.elementIds, Boolean(args.force))
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, deletedIds: res.deletedIds }
    }

    case 'element_set_binding': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const elementId = String(args.elementId || '').trim()
      if (!elementId) throw new Error('"elementId" is required.')
      const res = setElementBinding(scene, elementId, {
        textBinding: args.textBinding,
        stateBinding: args.stateBinding,
        stateTargets: args.stateTargets,
        stateOrder: args.stateOrder,
      })
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, element: res.element }
    }

    case 'element_set_animation': {
      const scene = await resolveTargetScene(args.sceneId ? String(args.sceneId) : undefined)
      const elementId = String(args.elementId || '').trim()
      if (!elementId) throw new Error('"elementId" is required.')
      const res = setElementAnimation(scene, elementId, {
        enter: args.enter,
        transition: args.transition,
      })
      await saveSceneData(res.scene, scene.id)
      return { success: true, sceneId: res.scene.id, elementId: res.element.id, animation: res.element.animation }
    }

    // ── 4. Assets ───────────────────────────────────────────────────────────
    case 'asset_list': {
      return withOnlineOrOffline(
        () => apiFetch('GET', '/api/assets'),
        async () => ({ assets: await listAssetsOffline() }),
      )
    }

    case 'asset_upload': {
      const filePath = resolve(String(args.filePath || ''))
      const file = Bun.file(filePath)
      if (!(await file.exists())) throw new Error(`Asset file not found: ${filePath}`)
      const extKey = extname(filePath).toLowerCase()
      const typeInfo = EXT_TO_MIME[extKey]
      if (!typeInfo) throw new Error('Only SVG, PNG, JPEG, WEBP, and GIF assets are supported.')
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_ASSET_SIZE) {
        throw new Error('Asset must be between 1 byte and 10 MB.')
      }
      const originalName = basename(filePath)

      const uploaded = await withOnlineOrOffline(
        async () => {
          const formData = new FormData()
          formData.append('file', new File([bytes], originalName, { type: typeInfo.mime }))
          const res = await apiFetch('POST', '/api/assets', { formData })
          return res.asset as { id: string; name: string; url: string }
        },
        async () => {
          await mkdir(ASSET_DIRECTORY, { recursive: true })
          const safeOriginal = originalName.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[-.]+/, '') || `asset.${typeInfo.ext}`
          const filename = `${crypto.randomUUID()}_${safeOriginal.replace(/\.[^.]+$/, '')}.${typeInfo.ext}`
          await Bun.write(`${ASSET_DIRECTORY}/${filename}`, bytes)
          return {
            id: filename,
            name: safeOriginal,
            url: `/uploads/${encodeURIComponent(filename)}`,
          }
        },
      )

      if (args.addToSceneId) {
        const scene = await resolveTargetScene(String(args.addToSceneId))
        const res = addElement(scene, {
          type: 'image',
          name: args.name ? String(args.name) : uploaded.name,
          src: uploaded.url,
          x: args.x !== undefined ? Number(args.x) : 180,
          y: args.y !== undefined ? Number(args.y) : 180,
          width: args.width !== undefined ? Number(args.width) : 360,
          height: args.height !== undefined ? Number(args.height) : 240,
        })
        await saveSceneData(res.scene, scene.id)
        return { success: true, asset: uploaded, addedElement: res.element, sceneId: res.scene.id }
      }

      return { success: true, asset: uploaded }
    }

    case 'asset_delete': {
      const assetId = basename(String(args.assetId || '').trim())
      if (!assetId || assetId === '.' || assetId === '..') throw new Error('Valid "assetId" is required.')

      if (!args.force) {
        const store = createOfflineCollectionStore()
        const { collections } = await store.list()
        const refs: Array<{ collectionId: string; collectionName: string; sceneIds: string[] }> = []
        for (const col of collections) {
          const scenesFile = Bun.file(join('collections', `${col.id}.json`))
          if (!(await scenesFile.exists())) continue
          try {
            const scenes = JSON.parse(await scenesFile.text()) as SceneData[]
            const matchingSceneIds: string[] = []
            for (const s of scenes) {
              if (extractReferencedAssetIds([s]).includes(assetId)) {
                matchingSceneIds.push(s.id)
              }
            }
            if (matchingSceneIds.length > 0) {
              refs.push({ collectionId: col.id, collectionName: col.name, sceneIds: matchingSceneIds })
            }
          } catch {
            // Skip unreadable collection
          }
        }
        if (refs.length > 0) {
          throw new Error(
            `Asset "${assetId}" is still referenced by scenes: ${JSON.stringify(refs)}. Pass force: true to delete anyway.`,
          )
        }
      }

      return withOnlineOrOffline(
        () => apiFetch('DELETE', `/api/assets/${encodeURIComponent(assetId)}`),
        async () => {
          const targetPath = join(ASSET_DIRECTORY, assetId)
          if (!(await Bun.file(targetPath).exists())) throw new Error(`Asset "${assetId}" not found.`)
          await unlink(targetPath)
          return { success: true, message: 'Asset deleted successfully' }
        },
      )
    }

    // ── 5. Control Panel (/control) ─────────────────────────────────────────
    case 'control_get_state': {
      const [state, { scenes }] = await Promise.all([
        withOnlineOrOffline(
          () => apiFetch('GET', '/api/control-state'),
          () => createOfflineControlStore().read(),
        ),
        fetchActiveScenes(),
      ])
      const refs = collectSceneControlGroups(scenes)
      return {
        state,
        referencedByActiveScenes: {
          counters: [...refs.counters],
          eventStates: [...refs.eventStates],
          timers: [...refs.timers],
          texts: [...refs.texts],
        },
      }
    }

    case 'control_counter': {
      const action = String(args.action || '')
      const counterName = String(args.name || '')
      const invalid = validateControlName(counterName)
      if (!counterName || invalid) throw new Error(invalid || '"name" is required.')

      if (action === 'set') {
        const value = Number(args.value)
        if (!Number.isFinite(value)) throw new Error('"value" must be a finite number.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/counters/${encodeURIComponent(counterName)}/set`, { json: { value } }),
          async () => ({ success: true, data: await createOfflineControlStore().setCounter(counterName, value) }),
        )
      }
      if (action === 'inc' || action === 'dec' || action === 'reset') {
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/counters/${encodeURIComponent(counterName)}/${action}`),
          async () => {
            const store = createOfflineControlStore()
            const data = action === 'inc'
              ? await store.bumpCounter(counterName, 1)
              : action === 'dec'
                ? await store.bumpCounter(counterName, -1)
                : await store.resetCounter(counterName)
            return { success: true, data }
          },
        )
      }
      throw new Error(`Unknown control_counter action "${action}".`)
    }

    case 'control_event_state': {
      const action = String(args.action || '')
      const group = String(args.group || '')
      const invalid = validateControlName(group)
      if (!group || invalid) throw new Error(invalid || '"group" is required.')

      if (action === 'set') {
        const value = String(args.value || '')
        if (!value) throw new Error('"value" must be a non-empty string.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/event-states/${encodeURIComponent(group)}/set`, { json: { value } }),
          async () => ({ success: true, data: await createOfflineControlStore().setEventState(group, value) }),
        )
      }
      if (action === 'add_option') {
        const option = String(args.option || '').trim()
        if (!option) throw new Error('"option" is required.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/event-states/${encodeURIComponent(group)}/options/add`, { json: { option } }),
          async () => ({ success: true, data: await createOfflineControlStore().addEventStateOption(group, option) }),
        )
      }
      if (action === 'remove_option') {
        const option = String(args.option || '')
        if (!option) throw new Error('"option" is required.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/event-states/${encodeURIComponent(group)}/options/remove`, { json: { option } }),
          async () => ({ success: true, data: await createOfflineControlStore().removeEventStateOption(group, option) }),
        )
      }
      if (action === 'set_color') {
        const option = String(args.option || '')
        const color = String(args.color ?? '')
        if (!option) throw new Error('"option" is required.')
        if (color && !/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color.trim())) {
          throw new Error('"color" must be a hex color (e.g. #e10600) or empty string.')
        }
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/event-states/${encodeURIComponent(group)}/options/color`, { json: { option, color } }),
          async () => ({ success: true, data: await createOfflineControlStore().setEventStateOptionColor(group, option, color) }),
        )
      }
      if (action === 'set_obs_scene') {
        const option = String(args.option || '')
        const sceneName = String(args.sceneName ?? '')
        if (!option) throw new Error('"option" is required.')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/event-states/${encodeURIComponent(group)}/options/obs-scene`, { json: { option, sceneName } }),
          async () => ({ success: true, data: await createOfflineControlStore().setEventStateOptionObsScene(group, option, sceneName) }),
        )
      }
      throw new Error(`Unknown control_event_state action "${action}".`)
    }

    case 'control_timer': {
      const action = String(args.action || '')
      const timerName = String(args.name || '')
      const invalid = validateControlName(timerName)
      if (!timerName || invalid) throw new Error(invalid || '"name" is required.')

      if (action === 'start') {
        const body: Record<string, unknown> = {}
        if (args.mode === 'countdown' || args.mode === 'countup') body.mode = args.mode
        if (args.durationMs !== undefined) body.durationMs = Number(args.durationMs)
        if (args.restart !== undefined) body.restart = Boolean(args.restart)
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/timers/${encodeURIComponent(timerName)}/start`, { json: body }),
          async () => ({
            success: true,
            data: await createOfflineControlStore().startTimer(timerName, body.mode as any, body.durationMs as any, body.restart === true),
          }),
        )
      }
      if (action === 'pause' || action === 'reset') {
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/timers/${encodeURIComponent(timerName)}/${action}`),
          async () => {
            const store = createOfflineControlStore()
            const data = action === 'pause' ? await store.pauseTimer(timerName) : await store.resetTimer(timerName)
            return { success: true, data }
          },
        )
      }
      if (action === 'configure') {
        const body: Record<string, unknown> = {}
        if (args.mode === 'countdown' || args.mode === 'countup') body.mode = args.mode
        if (args.durationMs !== undefined) body.durationMs = Number(args.durationMs)
        if (args.continueBelowZero !== undefined) body.continueBelowZero = Boolean(args.continueBelowZero)
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/timers/${encodeURIComponent(timerName)}/configure`, { json: body }),
          async () => ({ success: true, data: await createOfflineControlStore().configureTimer(timerName, body as any) }),
        )
      }
      throw new Error(`Unknown control_timer action "${action}".`)
    }

    case 'control_text_and_panel': {
      const action = String(args.action || '')
      if (action === 'set_text') {
        const textName = String(args.name || '')
        const invalid = validateControlName(textName)
        if (!textName || invalid) throw new Error(invalid || '"name" is required.')
        const value = String(args.value ?? '')
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/texts/${encodeURIComponent(textName)}/set`, { json: { value } }),
          async () => ({ success: true, data: await createOfflineControlStore().setControlText(textName, value) }),
        )
      }
      if (action === 'set_override' || action === 'clear_override') {
        const key = String(args.key || '')
        const invalid = validateControlKey(key)
        if (invalid) throw new Error(invalid)
        const reset = action === 'clear_override'
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/text-overrides/${encodeURIComponent(key)}/set`, {
            json: reset ? { reset: true } : { prefix: args.prefix, suffix: args.suffix },
          }),
          async () => {
            const store = createOfflineControlStore()
            const data = reset
              ? await store.clearTextOverride(key)
              : await store.setTextOverride(key, { prefix: args.prefix, suffix: args.suffix })
            return { success: true, data }
          },
        )
      }
      if (action === 'set_hidden') {
        const key = String(args.key || '')
        const invalid = validateControlKey(key)
        if (invalid) throw new Error(invalid)
        const hidden = Boolean(args.hidden)
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/hidden/${encodeURIComponent(key)}/set`, { json: { hidden } }),
          async () => ({ success: true, data: await createOfflineControlStore().setControlHidden(key, hidden) }),
        )
      }
      if (action === 'set_collapsed') {
        const key = String(args.key || '')
        const invalid = validatePanelKey(key)
        if (invalid) throw new Error(invalid)
        const collapsed = Boolean(args.collapsed)
        return withOnlineOrOffline(
          () => apiFetch('POST', `/api/control-state/panels/${encodeURIComponent(key)}/collapse`, { json: { collapsed } }),
          async () => ({ success: true, data: await createOfflineControlStore().setPanelCollapsed(key, collapsed) }),
        )
      }
      if (action === 'set_panel_order') {
        if (!Array.isArray(args.order)) throw new Error('"order" must be an array of panel keys.')
        const order = args.order.map(String)
        return withOnlineOrOffline(
          () => apiFetch('POST', '/api/control-state/panels/order', { json: { order } }),
          async () => ({ success: true, data: await createOfflineControlStore().setPanelOrder(order) }),
        )
      }
      throw new Error(`Unknown control_text_and_panel action "${action}".`)
    }

    // ── 6. Chat, Connectors & Archive ───────────────────────────────────────
    case 'platform_connector': {
      const action = String(args.action || 'get')
      if (action === 'get') {
        const result = await withOnlineOrOffline(
          () => apiFetch('GET', '/api/platform-connector'),
          async () => ({
            configV2: await loadPlatformConfigFile(PLATFORM_CONFIG_FILE),
            statusV2: null,
            mode: 'offline',
          }),
        )
        return redactPlatformConfigPayload(result)
      }
      if (action === 'configure') {
        const patch = sanitizePlatformPatch(args)
        const result = await withOnlineOrOffline(
          () => apiFetch('POST', '/api/platform-connector', { json: patch }),
          async () => ({
            success: true,
            mode: 'offline',
            configV2: await savePlatformConfigFile(PLATFORM_CONFIG_FILE, patch),
          }),
        )
        return redactPlatformConfigPayload(result)
      }
      throw new Error(`Unknown platform_connector action "${action}".`)
    }

    case 'chat_inject_test': {
      const payload: Record<string, unknown> = {}
      if (args.kind) payload.kind = String(args.kind)
      if (args.eventKind) payload.eventKind = String(args.eventKind)
      if (args.platform) payload.platform = String(args.platform)
      if (args.author !== undefined) payload.author = String(args.author)
      if (args.authorColor !== undefined) payload.authorColor = String(args.authorColor)
      if (args.message !== undefined) payload.message = String(args.message)
      if (args.avatar !== undefined) payload.avatar = String(args.avatar)
      if (Array.isArray(args.badges)) payload.badges = args.badges
      if (Array.isArray(args.runs)) payload.runs = args.runs
      if (args.highlight && typeof args.highlight === 'object') payload.highlight = args.highlight
      if (Array.isArray(args.topViewers)) payload.topViewers = args.topViewers
      return await apiFetch('POST', '/api/chat/dev-inject', { json: payload })
    }

    case 'chat_notif_review': {
      const action = String(args.action || 'get')
      if (action === 'get') {
        return await apiFetch('GET', '/api/chat/notif')
      }
      if (action === 'step') {
        const direction = String(args.direction || '')
        if (!['up', 'down', 'latest'].includes(direction)) {
          throw new Error('"direction" must be "up", "down", or "latest".')
        }
        return await apiFetch('POST', '/api/chat/notif/step', { json: { direction } })
      }
      throw new Error(`Unknown chat_notif_review action "${action}".`)
    }

    case 'chat_archive': {
      const action = String(args.action || '')
      if (action === 'list') {
        return withOnlineOrOffline(
          () => apiFetch('GET', '/api/chat/archive'),
          async () => ({ sessions: await new ChatArchiveManager().listSessions() }),
        )
      }
      if (action === 'start_session') {
        return await apiFetch('POST', '/api/chat/archive/session/start')
      }
      if (action === 'end_session') {
        return await apiFetch('POST', '/api/chat/archive/session/end')
      }
      if (action === 'delete_session') {
        const sessionId = String(args.sessionId || '').trim()
        if (!sessionId) throw new Error('"sessionId" is required.')
        return withOnlineOrOffline(
          () => apiFetch('DELETE', `/api/chat/archive/${encodeURIComponent(sessionId)}`),
          async () => {
            const deleted = await new ChatArchiveManager().deleteSession(sessionId)
            if (!deleted) throw new Error(`Session "${sessionId}" not found.`)
            return { success: true, sessionId }
          },
        )
      }
      if (action === 'get_chats') {
        const sessionId = String(args.sessionId || '').trim()
        if (!sessionId) throw new Error('"sessionId" is required.')
        const offset = Math.max(0, Number(args.offset) || 0)
        const limit = Math.max(1, Math.min(500, Number(args.limit) || 50))
        return withOnlineOrOffline(
          () => apiFetch('GET', `/api/chat/archive/${encodeURIComponent(sessionId)}/chats?offset=${offset}&limit=${limit}`),
          () => new ChatArchiveManager().getSessionChats(sessionId, offset, limit),
        )
      }
      if (action === 'align') {
        const sessionId = String(args.sessionId || '').trim()
        const chatSeq = Number(args.chatSeq)
        const videoTime = String(args.videoTime || '').trim()
        if (!sessionId || !chatSeq || !videoTime) throw new Error('"sessionId", "chatSeq", and "videoTime" are required.')
        return withOnlineOrOffline(
          () => apiFetch('GET', `/api/chat/archive/${encodeURIComponent(sessionId)}/align?chatSeq=${chatSeq}&videoTime=${encodeURIComponent(videoTime)}`),
          () => new ChatArchiveManager().calculateAlignment(sessionId, chatSeq, videoTime),
        )
      }
      if (action === 'export') {
        const sessionId = String(args.sessionId || '').trim()
        if (!sessionId) throw new Error('"sessionId" is required.')
        const format = (args.format || 'srt') as 'srt' | 'vtt' | 'csv' | 'json'
        const offset = Number(args.offset) || 0
        const mode = (args.mode || 'stack') as 'stack' | 'single'
        const lines = Number(args.lines) || 5
        const ttl = Number(args.ttl) || 8
        const tags = args.tags === undefined ? true : Boolean(args.tags)

        const exported = await withOnlineOrOffline(
          async () => {
            const qs = new URLSearchParams({
              format,
              offset: String(offset),
              mode,
              lines: String(lines),
              ttl: String(ttl),
              tags: tags ? '1' : '0',
            })
            const res = (await apiFetch('GET', `/api/chat/archive/${encodeURIComponent(sessionId)}/export?${qs}`, { rawResponse: true })) as Response
            const content = await res.text()
            const disp = res.headers.get('Content-Disposition') || ''
            const match = disp.match(/filename="?([^"]+)"?/i)
            return { filename: match?.[1] || `${sessionId}.${format}`, content }
          },
          async () => {
            const res = await new ChatArchiveManager().exportSession(sessionId, { format, offset, mode, lines, ttl, tags })
            return { filename: res.filename, content: res.content }
          },
        )

        if (args.outputPath) {
          const out = resolve(String(args.outputPath))
          await mkdir(dirname(out), { recursive: true })
          await Bun.write(out, exported.content)
          return {
            success: true,
            outputPath: out,
            filename: exported.filename,
            bytes: Buffer.byteLength(exported.content, 'utf-8'),
            preview: exported.content.slice(0, 600),
          }
        }
        return {
          success: true,
          filename: exported.filename,
          bytes: Buffer.byteLength(exported.content, 'utf-8'),
          content: exported.content.length > 8000 ? `${exported.content.slice(0, 8000)}\n... [truncated; pass outputPath to save full file]` : exported.content,
        }
      }
      throw new Error(`Unknown chat_archive action "${action}".`)
    }

    // ── 7. F1GStats & Tebak Podium ──────────────────────────────────────────
    case 'f1_data_get': {
      return withOnlineOrOffline(
        async () => {
          const [f1, connector] = await Promise.all([
            apiFetch('GET', '/api/f1-data'),
            apiFetch('GET', '/api/platform-connector').catch(() => null),
          ])
          return { ...f1, f1Logos: connector?.f1Logos || {} }
        },
        async () => ({
          ...readOfflineF1Snapshot(),
          f1Logos: await discoverF1LogosLocal(),
        }),
      )
    }

    case 'f1_config_manage': {
      const target = String(args.target || '')
      const action = String(args.action || '')
      if (target !== 'templates' && target !== 'radio_keywords') {
        throw new Error('"target" must be "templates" or "radio_keywords".')
      }
      const filePath = target === 'templates' ? F1_TEMPLATES_FILE : F1_RADIO_KEYWORDS_FILE
      const defaults = target === 'templates' ? DEFAULT_F1_TEMPLATES : { teams: {}, drivers: [] }

      if (action === 'get') {
        const file = Bun.file(filePath)
        const exists = await file.exists()
        if (!exists) {
          return { target, filePath, customFileExists: false, data: defaults }
        }
        const data = JSON.parse(await file.text())
        return { target, filePath, customFileExists: true, data }
      }
      if (action === 'set') {
        if (!args.data || typeof args.data !== 'object' || Array.isArray(args.data)) {
          throw new Error('"data" must be a JSON object when action="set".')
        }
        await writeFileAtomic(filePath, JSON.stringify(args.data, null, 2))
        return { success: true, target, filePath, note: 'Saved atomically; LiveOverlay auto-reloads on mtime without restart.' }
      }
      if (action === 'reset') {
        const file = Bun.file(filePath)
        if (await file.exists()) await unlink(filePath)
        return { success: true, target, filePath, resetToDefaults: true, data: defaults }
      }
      throw new Error(`Unknown f1_config_manage action "${action}".`)
    }

    case 'podium_manage': {
      const action = String(args.action || '')
      if (action === 'state') {
        return withOnlineOrOffline(
          () => apiFetch('GET', '/api/podium/state'),
          async () => ({ mode: 'offline', state: await new PodiumStore().loadState() }),
        )
      }
      if (action === 'history') {
        return withOnlineOrOffline(
          () => apiFetch('GET', '/api/podium/history'),
          () => new PodiumStore().loadHistory(),
        )
      }
      if (action === 'open') {
        const body: Record<string, unknown> = { source: args.source === 'auto' ? 'auto' : 'manual' }
        for (const key of ['raceId', 'season', 'round', 'sessionName', 'kind', 'drivers'] as const) {
          if (args[key] !== undefined) body[key] = args[key]
        }
        return await apiFetch('POST', '/api/podium/open', { json: body })
      }
      if (action === 'lock') {
        const body: Record<string, unknown> = { source: args.source === 'auto' ? 'auto' : 'manual' }
        if (args.raceId !== undefined) body.raceId = args.raceId
        return await apiFetch('POST', '/api/podium/lock', { json: body })
      }
      if (action === 'resolve') {
        if (!Array.isArray(args.actual) || args.actual.length !== 3) {
          throw new Error('"actual" must be an array of 3 drivers [P1, P2, P3].')
        }
        const body: Record<string, unknown> = {
          actual: args.actual.map(String),
          source: args.source === 'auto' ? 'auto' : 'manual',
        }
        if (args.raceId !== undefined) body.raceId = args.raceId
        return await apiFetch('POST', '/api/podium/resolve', { json: body })
      }
      if (action === 'clear') {
        return await apiFetch('POST', '/api/podium/clear')
      }
      if (action === 'reset') {
        return await apiFetch('POST', '/api/podium/reset')
      }
      throw new Error(`Unknown podium_manage action "${action}".`)
    }

    default:
      throw new Error(`Unknown tool: "${name}"`)
  }
}

// ─── JSON-RPC 2.0 Stdio Framing & Dispatch ───────────────────────────────────

let useContentLengthFraming = false

function sendJsonRpc(msg: Record<string, unknown>): void {
  const json = JSON.stringify(msg)
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf-8')
    writeStdout(`Content-Length: ${byteLen}\r\n\r\n${json}`)
  } else {
    writeStdout(`${json}\n`)
  }
}

async function handleJsonRpcMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return
  const hasId = msg.id !== undefined && msg.id !== null
  const method = String(msg.method || '')

  // Notifications carry no id and expect no reply.
  if (!hasId) return

  try {
    if (method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : ''
      const protocolVersion = /^(2024|2025)-/.test(requested) ? requested : '2025-03-26'
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'liveoverlay', version: '1.2.0' },
        },
      })
      return
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } })
      return
    }

    if (method === 'tools/call') {
      const toolName = String(msg.params?.name || '')
      const toolArgs = msg.params?.arguments ?? {}
      try {
        const result = await handleToolCall(toolName, toolArgs)
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } catch (toolErr: any) {
        const errText = toolErr?.message ? String(toolErr.message) : String(toolErr)
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errText }],
          },
        })
      }
      return
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (err: any) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: err?.message || 'Internal error' },
    })
  }
}

let incomingBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
let processingChain: Promise<void> = Promise.resolve()

function enqueueMessage(rawJson: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return
  }
  processingChain = processingChain
    .then(() => handleJsonRpcMessage(parsed))
    .catch((err) => console.error('[liveoverlay-mcp] unhandled error:', err))
}

function drainIncomingBuffer(): void {
  while (incomingBuffer.length > 0) {
    // Skip leading whitespace/newlines when idle
    const firstByte = incomingBuffer[0]
    if (firstByte === 0x0a || firstByte === 0x0d || firstByte === 0x20 || firstByte === 0x09) {
      incomingBuffer = incomingBuffer.subarray(1)
      continue
    }

    // Detect Content-Length header framing
    const prefix = incomingBuffer.subarray(0, Math.min(incomingBuffer.length, 32)).toString('ascii')
    if (/^content-length:/i.test(prefix)) {
      const headerEnd = incomingBuffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const headerText = incomingBuffer.subarray(0, headerEnd).toString('ascii')
      const match = headerText.match(/content-length:\s*(\d+)/i)
      if (!match?.[1]) {
        incomingBuffer = incomingBuffer.subarray(headerEnd + 4)
        continue
      }
      const contentLen = Number(match[1])
      const bodyStart = headerEnd + 4
      if (incomingBuffer.length < bodyStart + contentLen) return
      useContentLengthFraming = true
      const body = incomingBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf-8')
      incomingBuffer = incomingBuffer.subarray(bodyStart + contentLen)
      enqueueMessage(body)
      continue
    }

    // Standard MCP newline-delimited JSON framing
    const nl = incomingBuffer.indexOf(0x0a)
    if (nl < 0) return
    const line = incomingBuffer.subarray(0, nl).toString('utf-8').trim()
    incomingBuffer = incomingBuffer.subarray(nl + 1)
    if (line) enqueueMessage(line)
  }
}

process.stdin.on('data', (chunk: Buffer | string) => {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk
  incomingBuffer = Buffer.concat([incomingBuffer, buf])
  drainIncomingBuffer()
})

process.stdin.on('end', () => {
  void processingChain.finally(() => process.exit(0))
})

process.stdin.resume()
