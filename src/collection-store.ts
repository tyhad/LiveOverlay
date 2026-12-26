import { mkdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  extractControlStateSlice,
  type ControlStateData,
  type ControlStateStore,
} from './control-state'
import {
  SceneStore,
  createDefaultScene,
  normalizeScene,
  normalizeSceneId,
  writeFileAtomic,
  type SceneData,
} from './scene-store'
import { createZip, extractZip } from './zip'

export interface CollectionMeta {
  id: string
  name: string
  updatedAt: string
}

export interface CollectionIndex {
  activeId: string
  collections: CollectionMeta[]
}

export interface CollectionSummary extends CollectionMeta {
  sceneCount: number
  active: boolean
}

export interface CollectionArchiveManifest {
  formatVersion: 1
  name: string
  exportedAt: string
  sceneCount: number
  assetCount: number
}

export interface CollectionStoreOptions {
  collectionsDir?: string
  legacyScenesFile?: string
  assetDir?: string
  controlStateStore?: ControlStateStore
}

const ALLOWED_ASSET_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'])
const MAX_COLLECTION_NAME_LENGTH = 64
const decoder = new TextDecoder()
const encoder = new TextEncoder()

function cleanCollectionName(name: unknown): string {
  const clean = String(name ?? '').trim()
  if (!clean) {
    throw { status: 400, message: 'Collection name is required' }
  }
  if (clean.length > MAX_COLLECTION_NAME_LENGTH) {
    throw { status: 400, message: `Collection name must be at most ${MAX_COLLECTION_NAME_LENGTH} characters` }
  }
  return clean
}

function safeAssetFilename(raw: string): string | null {
  const name = basename(raw)
  if (!name || name !== raw || name.startsWith('.') || name.includes('..') || name.includes('/') || name.includes('\\')) {
    return null
  }
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = name.slice(dot + 1).toLowerCase()
  if (!ALLOWED_ASSET_EXTS.has(ext)) return null
  return name
}

function safeDownloadFilename(name: string, fallbackId: string): string {
  const clean = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return `${clean || fallbackId}.zip`
}

function isZipBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false
  return bytes[0] === 0x50 && bytes[1] === 0x4b && (
    (bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06)
  )
}

function hasControlStateContent(slice: Partial<ControlStateData>): boolean {
  return Boolean(
    (slice.counters && Object.keys(slice.counters).length > 0) ||
    (slice.eventStates && Object.keys(slice.eventStates).length > 0) ||
    (slice.timers && Object.keys(slice.timers).length > 0) ||
    (slice.texts && Object.keys(slice.texts).length > 0) ||
    (slice.hiddenControls && Object.keys(slice.hiddenControls).length > 0) ||
    (slice.textOverrides && Object.keys(slice.textOverrides).length > 0) ||
    (slice.collapsedPanels && Object.keys(slice.collapsedPanels).length > 0) ||
    (slice.panelOrder && slice.panelOrder.length > 0)
  )
}

/** Return sorted unique upload filenames referenced by `/uploads/...` element `src` URLs. */
export function extractReferencedAssetIds(scenes: SceneData[]): string[] {
  const ids = new Set<string>()
  for (const scene of scenes) {
    for (const el of scene?.elements || []) {
      const src = typeof el?.src === 'string' ? el.src.trim() : ''
      if (!src) continue
      const match = src.match(/(?:^|\/)uploads\/([^?#]+)/)
      if (!match?.[1]) continue
      let decoded: string
      try {
        decoded = decodeURIComponent(match[1])
      } catch {
        continue
      }
      const safe = safeAssetFilename(decoded)
      if (safe) ids.add(safe)
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b))
}

export class CollectionStore {
  private readonly collectionsDir: string
  private readonly indexPath: string
  private readonly legacyScenesFile: string
  private readonly assetDir: string
  private readonly controlStateStore?: ControlStateStore
  private readonly sceneStores = new Map<string, SceneStore>()

  constructor(options: CollectionStoreOptions = {}) {
    this.collectionsDir = options.collectionsDir || 'collections'
    this.indexPath = join(this.collectionsDir, 'index.json')
    this.legacyScenesFile = options.legacyScenesFile || 'scenes.json'
    this.assetDir = options.assetDir || 'public/uploads'
    this.controlStateStore = options.controlStateStore
  }

  private collectionFilePath(id: string): string {
    return join(this.collectionsDir, `${id}.json`)
  }

  private getSceneStore(id: string): SceneStore {
    let store = this.sceneStores.get(id)
    if (!store) {
      store = new SceneStore(this.collectionFilePath(id))
      this.sceneStores.set(id, store)
    }
    return store
  }

  private async readIndexRaw(): Promise<CollectionIndex | null> {
    const file = Bun.file(this.indexPath)
    if (!(await file.exists())) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(await file.text())
    } catch {
      throw {
        status: 409,
        message: `Cannot read ${this.indexPath}: invalid JSON. Repair or remove the file first.`,
      }
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as CollectionIndex).collections) ||
      (parsed as CollectionIndex).collections.length === 0
    ) {
      throw {
        status: 409,
        message: `Cannot read ${this.indexPath}: expected non-empty collections array.`,
      }
    }
    const index = parsed as CollectionIndex
    if (!index.collections.some((c) => c.id === index.activeId)) {
      index.activeId = index.collections[0]!.id
    }
    return index
  }

  private async writeIndex(index: CollectionIndex): Promise<CollectionIndex> {
    await mkdir(this.collectionsDir, { recursive: true })
    await writeFileAtomic(this.indexPath, JSON.stringify(index, null, 2))
    return index
  }

  async ensureInitialized(): Promise<CollectionIndex> {
    const existing = await this.readIndexRaw()
    if (existing) return existing

    await mkdir(this.collectionsDir, { recursive: true })
    let initialScenes: SceneData[] = [createDefaultScene()]

    const legacyFile = Bun.file(this.legacyScenesFile)
    if (await legacyFile.exists()) {
      try {
        const parsed = JSON.parse(await legacyFile.text())
        if (Array.isArray(parsed) && parsed.length > 0) {
          initialScenes = parsed.map((scene, i) => normalizeScene(scene, i))
        }
      } catch {
        // Keep default scene if legacy file is unreadable; do not modify legacy file.
      }
    }

    await this.getSceneStore('default').persist(initialScenes)
    const now = new Date().toISOString()
    return this.writeIndex({
      activeId: 'default',
      collections: [{ id: 'default', name: 'Default', updatedAt: now }],
    })
  }

  private async touchUpdatedAt(id: string): Promise<void> {
    const index = await this.ensureInitialized()
    const target = index.collections.find((c) => c.id === id)
    if (!target) return
    target.updatedAt = new Date().toISOString()
    await this.writeIndex(index)
  }

  private generateUniqueId(index: CollectionIndex, name: string): string {
    const base = normalizeSceneId(name, 'collection')
    const taken = new Set(index.collections.map((c) => c.id))
    if (!taken.has(base)) return base
    let n = 2
    while (taken.has(`${base}-${n}`)) n++
    return `${base}-${n}`
  }

  private generateUniqueName(index: CollectionIndex, desiredName: string): string {
    const taken = new Set(index.collections.map((c) => c.name.toLowerCase()))
    if (!taken.has(desiredName.toLowerCase())) return desiredName
    let n = 2
    while (taken.has(`${desiredName} (${n})`.toLowerCase())) n++
    const candidate = `${desiredName} (${n})`
    return candidate.length <= MAX_COLLECTION_NAME_LENGTH
      ? candidate
      : `${desiredName.slice(0, MAX_COLLECTION_NAME_LENGTH - ` (${n})`.length)} (${n})`
  }

  // ─── Active Collection Scene Delegation (drop-in for SceneStore) ──────────

  async getActiveMeta(): Promise<CollectionMeta> {
    const index = await this.ensureInitialized()
    return index.collections.find((c) => c.id === index.activeId) || index.collections[0]!
  }

  async getScenes(): Promise<SceneData[]> {
    const active = await this.getActiveMeta()
    return this.getSceneStore(active.id).getScenes()
  }

  async getById(sceneId?: string): Promise<SceneData | null> {
    const active = await this.getActiveMeta()
    return this.getSceneStore(active.id).getById(sceneId)
  }

  async save(scene: SceneData, originalId?: string): Promise<SceneData> {
    const active = await this.getActiveMeta()
    const saved = await this.getSceneStore(active.id).save(scene, originalId)
    await this.touchUpdatedAt(active.id)
    return saved
  }

  async delete(sceneId: string): Promise<SceneData[]> {
    const active = await this.getActiveMeta()
    const scenes = await this.getSceneStore(active.id).delete(sceneId)
    await this.touchUpdatedAt(active.id)
    return scenes
  }

  // ─── Collection CRUD ──────────────────────────────────────────────────────

  async list(): Promise<{ activeId: string; collections: CollectionSummary[] }> {
    const index = await this.ensureInitialized()
    const summaries: CollectionSummary[] = []
    for (const meta of index.collections) {
      const readRes = await this.getSceneStore(meta.id).read()
      summaries.push({
        ...meta,
        sceneCount: readRes.scenesFileCorrupt ? 0 : readRes.scenes.length,
        active: meta.id === index.activeId,
      })
    }
    return { activeId: index.activeId, collections: summaries }
  }

  async create(
    rawName: string,
    options: { duplicateFromId?: string; scenes?: SceneData[]; activate?: boolean } = {}
  ): Promise<CollectionMeta> {
    const name = cleanCollectionName(rawName)
    const index = await this.ensureInitialized()
    let scenes: SceneData[]
    if (Array.isArray(options.scenes) && options.scenes.length > 0) {
      scenes = options.scenes.map((s, i) => normalizeScene(s, i))
    } else if (options.duplicateFromId) {
      if (!index.collections.some((c) => c.id === options.duplicateFromId)) {
        throw { status: 404, message: `Source collection "${options.duplicateFromId}" not found` }
      }
      const sourceScenes = await this.getSceneStore(options.duplicateFromId).getScenes()
      scenes = sourceScenes.map((s, i) => normalizeScene(structuredClone(s), i))
    } else {
      scenes = [createDefaultScene()]
    }

    const id = this.generateUniqueId(index, name)
    await this.getSceneStore(id).persist(scenes)
    const meta: CollectionMeta = { id, name, updatedAt: new Date().toISOString() }
    index.collections.push(meta)
    if (options.activate) index.activeId = id
    await this.writeIndex(index)
    return meta
  }

  async activate(id: string): Promise<CollectionMeta> {
    const index = await this.ensureInitialized()
    const target = index.collections.find((c) => c.id === id)
    if (!target) {
      throw { status: 404, message: `Collection "${id}" not found` }
    }
    index.activeId = target.id
    await this.writeIndex(index)
    return target
  }

  async rename(id: string, rawName: string): Promise<CollectionMeta> {
    const name = cleanCollectionName(rawName)
    const index = await this.ensureInitialized()
    const target = index.collections.find((c) => c.id === id)
    if (!target) {
      throw { status: 404, message: `Collection "${id}" not found` }
    }
    target.name = name
    target.updatedAt = new Date().toISOString()
    await this.writeIndex(index)
    return target
  }

  async deleteCollection(
    id: string,
    options: { cleanUnusedAssets?: boolean } = {}
  ): Promise<{ activeId: string; deletedAssets: string[] }> {
    const index = await this.ensureInitialized()
    const targetIdx = index.collections.findIndex((c) => c.id === id)
    if (targetIdx < 0) {
      throw { status: 404, message: `Collection "${id}" not found` }
    }
    if (index.collections.length <= 1) {
      throw { status: 400, message: 'Cannot delete the last remaining collection' }
    }

    const targetScenes = await this.getSceneStore(id).getScenes()
    const targetAssets = extractReferencedAssetIds(targetScenes)

    index.collections.splice(targetIdx, 1)
    if (index.activeId === id) {
      index.activeId = index.collections[0]!.id
    }
    await this.writeIndex(index)
    this.sceneStores.delete(id)
    await unlink(this.collectionFilePath(id)).catch(() => {})

    const deletedAssets: string[] = []
    if (options.cleanUnusedAssets && targetAssets.length > 0) {
      const stillUsed = new Set<string>()
      for (const meta of index.collections) {
        const scenes = await this.getSceneStore(meta.id).getScenes()
        for (const assetId of extractReferencedAssetIds(scenes)) stillUsed.add(assetId)
      }
      for (const assetId of targetAssets) {
        if (stillUsed.has(assetId)) continue
        const filePath = join(this.assetDir, assetId)
        try {
          await unlink(filePath)
          deletedAssets.push(assetId)
        } catch {
          // Ignore missing asset file
        }
      }
    }

    return { activeId: index.activeId, deletedAssets }
  }

  async moveScene(
    fromCollectionId: string,
    sceneId: string,
    toCollectionId: string
  ): Promise<{ scene: SceneData; fromScenes: SceneData[]; toScenes: SceneData[] }> {
    if (fromCollectionId === toCollectionId) {
      throw { status: 400, message: 'Target collection must be different from source collection' }
    }
    const index = await this.ensureInitialized()
    const fromMeta = index.collections.find((c) => c.id === fromCollectionId)
    const toMeta = index.collections.find((c) => c.id === toCollectionId)
    if (!fromMeta || !toMeta) {
      throw { status: 404, message: 'Source or target collection not found' }
    }

    const fromStore = this.getSceneStore(fromMeta.id)
    const toStore = this.getSceneStore(toMeta.id)
    const scene = await fromStore.getById(sceneId)
    if (!scene) {
      throw { status: 404, message: `Scene "${sceneId}" not found in "${fromMeta.name}"` }
    }

    // Crash-safe order: write to target first, then remove from source.
    await toStore.save(scene)
    const fromScenes = await fromStore.delete(scene.id)
    const toScenes = await toStore.getScenes()
    const now = new Date().toISOString()
    fromMeta.updatedAt = now
    toMeta.updatedAt = now
    await this.writeIndex(index)
    return { scene, fromScenes, toScenes }
  }

  // ─── Archive Export / Seamless Import ─────────────────────────────────────

  async exportArchive(id: string): Promise<{
    filename: string
    bytes: Uint8Array
    manifest: CollectionArchiveManifest
  }> {
    const index = await this.ensureInitialized()
    const meta = index.collections.find((c) => c.id === id)
    if (!meta) {
      throw { status: 404, message: `Collection "${id}" not found` }
    }
    const scenes = await this.getSceneStore(meta.id).getScenes()
    const entries: Array<{ name: string; data: Uint8Array }> = []

    const assetIds = extractReferencedAssetIds(scenes)
    let assetCount = 0
    for (const assetId of assetIds) {
      const file = Bun.file(join(this.assetDir, assetId))
      if (!(await file.exists())) continue
      const buf = new Uint8Array(await file.arrayBuffer())
      entries.push({ name: `uploads/${assetId}`, data: buf })
      assetCount++
    }

    if (this.controlStateStore) {
      const fullState = await this.controlStateStore.read()
      const slice = extractControlStateSlice(fullState, scenes)
      if (hasControlStateContent(slice)) {
        entries.push({
          name: 'control-state.json',
          data: encoder.encode(JSON.stringify(slice, null, 2)),
        })
      }
    }

    const manifest: CollectionArchiveManifest = {
      formatVersion: 1,
      name: meta.name,
      exportedAt: new Date().toISOString(),
      sceneCount: scenes.length,
      assetCount,
    }

    entries.unshift(
      { name: 'manifest.json', data: encoder.encode(JSON.stringify(manifest, null, 2)) },
      { name: 'scenes.json', data: encoder.encode(JSON.stringify(scenes, null, 2)) },
    )

    return {
      filename: safeDownloadFilename(meta.name, meta.id),
      bytes: createZip(entries),
      manifest,
    }
  }

  async importArchive(
    bytes: Uint8Array,
    options: { originalFilename?: string; activate?: boolean; overwriteControlState?: boolean } = {}
  ): Promise<{
    collection: CollectionMeta
    sceneCount: number
    restoredAssets: number
    skippedAssets: number
    restoredControls: number
  }> {
    let rawScenes: unknown
    let manifestName: string | undefined
    let rawControlState: Partial<ControlStateData> | undefined
    const uploadEntries: Array<{ filename: string; data: Uint8Array }> = []

    if (isZipBytes(bytes)) {
      let entries: Array<{ name: string; data: Uint8Array }>
      try {
        entries = extractZip(bytes)
      } catch (err: any) {
        throw { status: 400, message: err?.message || 'Invalid zip archive' }
      }
      const byName = new Map(entries.map((entry) => [entry.name, entry.data]))
      const scenesEntry = byName.get('scenes.json')
      if (!scenesEntry) {
        throw { status: 400, message: 'Archive is missing scenes.json' }
      }
      try {
        rawScenes = JSON.parse(decoder.decode(scenesEntry))
      } catch {
        throw { status: 400, message: 'Archive scenes.json is not valid JSON' }
      }

      const manifestEntry = byName.get('manifest.json')
      if (manifestEntry) {
        try {
          const parsed = JSON.parse(decoder.decode(manifestEntry))
          if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
            manifestName = parsed.name.trim()
          }
        } catch {
          // Non-fatal: fall back to filename
        }
      }

      const controlEntry = byName.get('control-state.json')
      if (controlEntry) {
        try {
          rawControlState = JSON.parse(decoder.decode(controlEntry))
        } catch {
          throw { status: 400, message: 'Archive control-state.json is not valid JSON' }
        }
      }

      for (const entry of entries) {
        if (!entry.name.startsWith('uploads/')) continue
        const rel = entry.name.slice('uploads/'.length)
        const safe = safeAssetFilename(rel)
        if (!safe) continue
        uploadEntries.push({ filename: safe, data: entry.data })
      }
    } else {
      let parsed: any
      try {
        parsed = JSON.parse(decoder.decode(bytes))
      } catch {
        throw { status: 400, message: 'File must be a valid .zip archive or .json scene export' }
      }
      if (Array.isArray(parsed)) {
        rawScenes = parsed
      } else if (parsed && Array.isArray(parsed.scenes)) {
        rawScenes = parsed.scenes
        if (typeof parsed.name === 'string' && parsed.name.trim()) manifestName = parsed.name.trim()
        if (parsed.controlState && typeof parsed.controlState === 'object') rawControlState = parsed.controlState
      } else {
        throw { status: 400, message: 'JSON file must contain a scenes array' }
      }
    }

    if (!Array.isArray(rawScenes) || rawScenes.length === 0) {
      throw { status: 400, message: 'Archive contains no scenes' }
    }

    const scenes = rawScenes.map((scene, i) => normalizeScene(scene, i))
    const fallbackName = (options.originalFilename || '')
      .replace(/\.(zip|json)$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim()
    const desiredName = (manifestName || fallbackName || 'Imported Collection').slice(0, MAX_COLLECTION_NAME_LENGTH)

    const index = await this.ensureInitialized()
    const name = this.generateUniqueName(index, desiredName)

    let restoredAssets = 0
    let skippedAssets = 0
    if (uploadEntries.length > 0) {
      await mkdir(this.assetDir, { recursive: true })
      for (const item of uploadEntries) {
        const destPath = join(this.assetDir, item.filename)
        if (await Bun.file(destPath).exists()) {
          skippedAssets++
          continue
        }
        await Bun.write(destPath, item.data)
        restoredAssets++
      }
    }

    const collection = await this.create(name, {
      scenes,
      activate: options.activate !== false,
    })

    let restoredControls = 0
    if (rawControlState && this.controlStateStore) {
      const merged = await this.controlStateStore.mergeSlice(rawControlState, {
        overwrite: Boolean(options.overwriteControlState),
      })
      restoredControls = merged.restoredCount
    }

    return {
      collection,
      sceneCount: scenes.length,
      restoredAssets,
      skippedAssets,
      restoredControls,
    }
  }
}
