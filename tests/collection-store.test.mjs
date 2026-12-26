import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CollectionStore } from '../src/collection-store.ts'
import { ControlStateStore, createEmptyControlState } from '../src/control-state.ts'

async function makeTempEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'liveoverlay-col-'))
  const collectionsDir = join(dir, 'collections')
  const legacyScenesFile = join(dir, 'scenes.json')
  const assetDir = join(dir, 'uploads')
  const controlStateFile = join(dir, 'control-state.json')

  const controlStateStore = new ControlStateStore({
    load: async () => {
      const f = Bun.file(controlStateFile)
      return (await f.exists()) ? JSON.parse(await f.text()) : null
    },
    save: async (state) => {
      await writeFile(controlStateFile, JSON.stringify(state, null, 2))
    },
  })

  const store = new CollectionStore({
    collectionsDir,
    legacyScenesFile,
    assetDir,
    controlStateStore,
  })

  return { dir, collectionsDir, legacyScenesFile, assetDir, controlStateFile, controlStateStore, store }
}

const makeScene = (id, name, elements = []) => ({
  id,
  name,
  canvas: { width: 1080, height: 1920, backgroundColor: 'transparent' },
  elements,
})

test('legacy scenes.json auto-migrates into collections/default.json', async () => {
  const env = await makeTempEnv()
  try {
    await writeFile(env.legacyScenesFile, JSON.stringify([makeScene('po2', 'F1_Portrait_2'), makeScene('outro', 'outro')]))
    const list = await env.store.list()
    assert.equal(list.activeId, 'default')
    assert.equal(list.collections.length, 1)
    assert.equal(list.collections[0].name, 'Default')
    assert.equal(list.collections[0].sceneCount, 2)

    const scenes = await env.store.getScenes()
    assert.deepEqual(scenes.map((s) => s.id), ['po2', 'outro'])
    // Legacy file untouched
    assert.equal((await Bun.file(env.legacyScenesFile).exists()), true)
  } finally {
    await rm(env.dir, { recursive: true, force: true })
  }
})

test('collection CRUD, moveScene conflict guard, and safe asset cleanup', async () => {
  const env = await makeTempEnv()
  try {
    const sharedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1])
    const uniquePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2])
    await Bun.write(join(env.assetDir, 'shared.png'), sharedPng)
    await Bun.write(join(env.assetDir, 'unique.png'), uniquePng)

    await env.store.save(makeScene('f1', 'F1', [
      { id: 'e1', type: 'image', name: 'shared', x: 0, y: 0, width: 100, height: 100, src: '/uploads/shared.png', style: {} },
      { id: 'e2', type: 'image', name: 'unique', x: 0, y: 0, width: 100, height: 100, src: '/uploads/unique.png', style: {} },
    ]))

    const second = await env.store.create('Gaming', {
      scenes: [
        makeScene('gaming', 'Gaming', [
          { id: 'g1', type: 'image', name: 'shared', x: 0, y: 0, width: 100, height: 100, src: '/uploads/shared.png', style: {} },
        ]),
      ],
    })

    await assert.rejects(
      () => env.store.moveScene('default', 'f1', 'default'),
      (err) => err.status === 400
    )

    // Move 'f1' into Gaming
    await env.store.moveScene('default', 'f1', second.id)
    assert.deepEqual((await env.store.getScenes()).map((s) => s.id), ['default'])

    // Deleting Gaming with cleanUnusedAssets removes unique.png (Wait: shared.png no longer in default!)
    await env.store.rename(second.id, 'Gaming Archive')
    const del = await env.store.deleteCollection(second.id, { cleanUnusedAssets: true })
    assert.deepEqual(del.deletedAssets.sort(), ['shared.png', 'unique.png'])
    assert.deepEqual(await readdir(env.assetDir), [])

    // Cannot delete last remaining collection
    await assert.rejects(
      () => env.store.deleteCollection('default'),
      (err) => err.status === 400
    )
  } finally {
    await rm(env.dir, { recursive: true, force: true })
  }
})

test('export and import archive seamlessly restores scenes, referenced PNGs, and control state slice', async () => {
  const env = await makeTempEnv()
  try {
    const usedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 99])
    const orphanPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0])
    await Bun.write(join(env.assetDir, 'f1-overlay.png'), usedPng)
    await Bun.write(join(env.assetDir, 'orphan-track.png'), orphanPng)

    const f1Col = await env.store.create('F1 2026', {
      activate: true,
      scenes: [
        makeScene('po2', 'F1_Portrait_2', [
          {
            id: 'img1',
            type: 'image',
            name: 'Overlay',
            x: 0,
            y: 0,
            width: 1080,
            height: 1920,
            src: '/uploads/f1-overlay.png',
            style: {},
            stateBinding: { enabled: true, source: 'eventState', group: 'FLAG' },
          },
          {
            id: 'txt1',
            type: 'text',
            name: 'Timer',
            x: 0,
            y: 0,
            width: 200,
            height: 50,
            style: {},
            textBinding: { enabled: true, source: 'timer', group: 'Timer' },
          },
          {
            id: 'txt2',
            type: 'text',
            name: 'Marquee',
            x: 0,
            y: 50,
            width: 400,
            height: 50,
            style: {},
            textBinding: { enabled: true, source: 'text', group: 'MID MARQUEE' },
          },
        ]),
        makeScene('outro', 'outro', []),
      ],
    })

    // Seed control state with used + unused groups + a running timer
    await env.controlStateStore.setEventStateOptionColor('FLAG', 'RED', '#ff0000')
    await env.controlStateStore.setEventStateOptionColor('FLAG', 'GREEN', '#00ff00')
    await env.controlStateStore.setEventState('FLAG', 'RED')
    await env.controlStateStore.startTimer('Timer', 'countdown', 60000, true)
    await env.controlStateStore.setTextOverride('timer:Timer', { prefix: 'Q1 : ', suffix: '' })
    await env.controlStateStore.setControlText('MID MARQUEE', 'CHECKERED FLAG')
    await env.controlStateStore.setControlText('UNUSED_GROUP', 'should-not-export')
    await env.controlStateStore.setPanelOrder(['eventState:FLAG', 'text:UNUSED_GROUP', 'timer:Timer'])

    const exported = await env.store.exportArchive(f1Col.id)
    assert.equal(exported.filename, 'F1-2026.zip')
    assert.equal(exported.manifest.sceneCount, 2)
    assert.equal(exported.manifest.assetCount, 1)

    // Wipe F1 collection, uploads, and reset control state to simulate clean 2027 state
    await env.store.deleteCollection(f1Col.id)
    await unlink(join(env.assetDir, 'f1-overlay.png'))
    await unlink(join(env.assetDir, 'orphan-track.png'))
    await writeFile(env.controlStateFile, JSON.stringify(createEmptyControlState(), null, 2))
    // Re-create a fresh ControlStateStore to drop in-memory cache
    const cleanControlStore = new ControlStateStore({
      load: async () => JSON.parse(await readFile(env.controlStateFile, 'utf8')),
      save: async (state) => writeFile(env.controlStateFile, JSON.stringify(state, null, 2)),
    })
    const reimportStore = new CollectionStore({
      collectionsDir: env.collectionsDir,
      legacyScenesFile: env.legacyScenesFile,
      assetDir: env.assetDir,
      controlStateStore: cleanControlStore,
    })

    const imported = await reimportStore.importArchive(exported.bytes, { originalFilename: exported.filename })
    assert.equal(imported.collection.name, 'F1 2026')
    assert.equal(imported.sceneCount, 2)
    assert.equal(imported.restoredAssets, 1)
    assert.equal(imported.skippedAssets, 0)
    assert.ok(imported.restoredControls >= 4)

    // Only referenced asset restored; orphan excluded
    assert.deepEqual(await readdir(env.assetDir), ['f1-overlay.png'])
    assert.deepEqual(new Uint8Array(await Bun.file(join(env.assetDir, 'f1-overlay.png')).arrayBuffer()), usedPng)

    // Control state restored cleanly & timer paused
    const restored = await cleanControlStore.read()
    assert.equal(restored.eventStates.FLAG.value, 'RED')
    assert.equal(restored.eventStates.FLAG.colors.RED, '#ff0000')
    assert.equal(restored.eventStates.FLAG.colors.GREEN, '#00ff00')
    assert.equal(restored.timers.Timer.isRunning, false)
    assert.equal(restored.timers.Timer.startedAtMs, null)
    assert.equal(restored.textOverrides['timer:Timer'].prefix, 'Q1 : ')
    assert.equal(restored.texts['MID MARQUEE'].value, 'CHECKERED FLAG')
    assert.equal(restored.texts.UNUSED_GROUP, undefined)
    assert.deepEqual(restored.panelOrder, ['eventState:FLAG', 'timer:Timer'])
  } finally {
    await rm(env.dir, { recursive: true, force: true })
  }
})
