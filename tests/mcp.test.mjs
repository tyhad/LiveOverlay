import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..')
const MCP_ENTRY = join(REPO_ROOT, 'src', 'mcp.ts')

class McpTestClient {
  constructor(env = {}, { contentLength = false } = {}) {
    this.contentLength = contentLength
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.stderrChunks = []
    const childEnv = { ...process.env, ...env }
    if (!('SETTINGS_SECRET' in env)) delete childEnv.SETTINGS_SECRET
    this.proc = Bun.spawn([process.execPath, MCP_ENTRY], {
      cwd: env.LIVEOVERLAY_ROOT || REPO_ROOT,
      env: childEnv,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    this._readStdout()
    this._readStderr()
  }

  async _readStderr() {
    const reader = this.proc.stderr.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        this.stderrChunks.push(Buffer.from(value).toString('utf-8'))
      }
    } catch {
      // Ignore on close
    }
  }

  async _readStdout() {
    const reader = this.proc.stdout.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        this.buffer = Buffer.concat([this.buffer, Buffer.from(value)])
        this._drain()
      }
    } catch {
      // Ignore on close
    }
  }

  _drain() {
    while (this.buffer.length > 0) {
      if (this.contentLength) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) return
        const header = this.buffer.subarray(0, headerEnd).toString('ascii')
        const match = header.match(/content-length:\s*(\d+)/i)
        if (!match) throw new Error(`Invalid MCP frame header: ${header}`)
        const len = Number(match[1])
        const start = headerEnd + 4
        if (this.buffer.length < start + len) return
        const body = this.buffer.subarray(start, start + len).toString('utf-8')
        this.buffer = this.buffer.subarray(start + len)
        this._dispatch(JSON.parse(body))
      } else {
        const nl = this.buffer.indexOf(0x0a)
        if (nl < 0) return
        const line = this.buffer.subarray(0, nl).toString('utf-8').trim()
        this.buffer = this.buffer.subarray(nl + 1)
        if (!line) continue
        this._dispatch(JSON.parse(line))
      }
    }
  }

  _dispatch(msg) {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve: res } = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      res(msg)
    }
  }

  request(method, params = {}) {
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const frame = this.contentLength
      ? `Content-Length: ${Buffer.byteLength(payload, 'utf-8')}\r\n\r\n${payload}`
      : `${payload}\n`
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`Timeout waiting for MCP response to ${method}. stderr: ${this.stderrChunks.join('')}`))
      }, 10_000)
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolvePromise(msg)
        },
      })
      this.proc.stdin.write(frame)
      this.proc.stdin.flush()
    })
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args })
    expect(res.error).toBeUndefined()
    const text = res.result?.content?.[0]?.text ?? ''
    if (res.result?.isError) {
      return { isError: true, text }
    }
    return { isError: false, data: JSON.parse(text) }
  }

  async close() {
    try {
      this.proc.stdin.end()
    } catch {}
    await this.proc.exited
  }
}

describe('LiveOverlay MCP Stdio Server', () => {
  let tempDir
  let client

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'liveoverlay-mcp-test-'))
    client = new McpTestClient({
      LIVEOVERLAY_ROOT: tempDir,
      LIVEOVERLAY_URL: 'http://127.0.0.1:1',
    })
  })

  afterAll(async () => {
    if (client) await client.close()
    if (tempDir) await rm(tempDir, { recursive: true, force: true })
  })

  test('initialize and tools/list expose all 32 specific tools cleanly', async () => {
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    })
    expect(init.result.protocolVersion).toBe('2025-03-26')
    expect(init.result.serverInfo.name).toBe('liveoverlay')

    const list = await client.request('tools/list')
    const names = list.result.tools.map((t) => t.name)
    expect(names.length).toBe(32)
    expect(names).toContain('server_status')
    expect(names).toContain('scene_inspect')
    expect(names).toContain('element_add')
    expect(names).toContain('element_patch')
    expect(names).toContain('element_align')
    expect(names).toContain('element_set_binding')
    expect(names).toContain('element_set_animation')
    expect(names).toContain('platform_connector')
    expect(names).toContain('podium_manage')
  })

  test('collections, scenes, granular elements, grouping, align, bindings, animation & delete guards', async () => {
    // Collection create & activate
    const colCreate = await client.callTool('collection_manage', {
      action: 'create',
      name: 'F1 2026 MCP',
      activate: true,
    })
    expect(colCreate.isError).toBe(false)
    expect(colCreate.data.activeId).toBe('f1-2026-mcp')

    // Scene create & canvas update
    const scCreate = await client.callTool('scene_manage', {
      action: 'create',
      name: 'Race Portrait',
      newId: 'race-portrait',
      width: 1080,
      height: 1920,
      backgroundColor: 'transparent',
    })
    expect(scCreate.isError).toBe(false)
    expect(scCreate.data.scene.canvas.width).toBe(1080)

    // Add parent card + child title + second text
    const card = await client.callTool('element_add', {
      sceneId: 'race-portrait',
      id: 'card-1',
      type: 'shape',
      name: 'Radio Card',
      x: 100,
      y: 200,
      width: 600,
      height: 180,
    })
    expect(card.isError).toBe(false)
    expect(card.data.element.id).toBe('card-1')

    const title = await client.callTool('element_add', {
      sceneId: 'race-portrait',
      id: 'title-1',
      type: 'text',
      name: 'Radio Title',
      x: 140,
      y: 230,
      width: 500,
      height: 50,
      text: 'TEAM RADIO',
    })
    expect(title.isError).toBe(false)

    // Batch patch + reparent preserving visual canvas position (140 - 100 = 40, 230 - 200 = 30)
    const patched = await client.callTool('element_patch', {
      sceneId: 'race-portrait',
      patches: [
        { id: 'title-1', parentId: 'card-1', style: { color: '#e10600', fontSize: 28 } },
        { id: 'card-1', locked: true },
      ],
    })
    expect(patched.isError).toBe(false)
    const updatedTitle = patched.data.updated.find((e) => e.id === 'title-1')
    expect(updatedTitle.parentId).toBe('card-1')
    expect(updatedTitle.x).toBe(40)
    expect(updatedTitle.y).toBe(30)
    expect(updatedTitle.style.color).toBe('#e10600')

    // Align child center-h relative to parent (600 - 500) / 2 = 50
    const aligned = await client.callTool('element_align', {
      sceneId: 'race-portrait',
      elementIds: ['title-1'],
      align: 'center-h',
    })
    expect(aligned.isError).toBe(false)
    expect(aligned.data.updated[0].x).toBe(50)

    // Set binding (F1 Team Radio chat notification) + animation
    const bound = await client.callTool('element_set_binding', {
      sceneId: 'race-portrait',
      elementId: 'title-1',
      textBinding: {
        enabled: true,
        source: 'chat',
        field: 'notif',
        displayStyle: 'f1Radio',
        template: '{platformTag} {author}\n{message}',
      },
      stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
      stateTargets: {
        idle: { opacity: 0, _visible: false, _direction: 'reverse' },
        showing: { opacity: 1, _visible: true, _direction: 'forward' },
      },
    })
    expect(bound.isError).toBe(false)
    expect(bound.data.element.textBinding.displayStyle).toBe('f1Radio')

    const anim = await client.callTool('element_set_animation', {
      sceneId: 'race-portrait',
      elementId: 'title-1',
      enter: {
        loop: false,
        sequence: [
          { type: 'delay', duration: 0.1 },
          { type: 'from', properties: { opacity: 0, y: 20 }, duration: 0.4, ease: 'power2.out' },
        ],
      },
      transition: {
        sequence: [{ type: 'to', properties: ['opacity'], duration: 0.3, ease: 'power2.out' }],
      },
    })
    expect(anim.isError).toBe(false)
    expect(anim.data.animation.enter.sequence.length).toBe(2)

    // Reorder & inspect
    const reordered = await client.callTool('element_reorder', {
      sceneId: 'race-portrait',
      elementId: 'card-1',
      action: 'front',
    })
    expect(reordered.isError).toBe(false)

    const inspected = await client.callTool('scene_inspect', { sceneId: 'race-portrait' })
    expect(inspected.isError).toBe(false)
    expect(inspected.data.elementCount).toBe(2)

    // Deleting locked parent fails unless force=true; forced delete unparents child cleanly
    const blockedDel = await client.callTool('element_delete', {
      sceneId: 'race-portrait',
      elementIds: ['card-1'],
    })
    expect(blockedDel.isError).toBe(true)

    const forcedDel = await client.callTool('element_delete', {
      sceneId: 'race-portrait',
      elementIds: ['card-1'],
      force: true,
    })
    expect(forcedDel.isError).toBe(false)

    const childAfter = await client.callTool('element_get', {
      sceneId: 'race-portrait',
      elementId: 'title-1',
    })
    expect(childAfter.data.element.parentId).toBeUndefined()
    // Visual position preserved: x = 50 + 100 = 150, y = 30 + 200 = 230
    expect(childAfter.data.element.x).toBe(150)
    expect(childAfter.data.element.y).toBe(230)
  })

  test('assets upload/reference guard, control panel, platform API key redaction, F1 configs & zip export/import', async () => {
    // Asset upload + place on scene + delete reference protection
    const sampleSvg = join(tempDir, 'badge.svg')
    await Bun.write(sampleSvg, '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>')
    const uploaded = await client.callTool('asset_upload', {
      filePath: sampleSvg,
      addToSceneId: 'race-portrait',
      name: 'Uploaded Logo',
    })
    expect(uploaded.isError).toBe(false)
    const assetId = uploaded.data.asset.id

    const blockedAssetDel = await client.callTool('asset_delete', { assetId })
    expect(blockedAssetDel.isError).toBe(true)
    expect(blockedAssetDel.text).toContain('still referenced')

    const forcedAssetDel = await client.callTool('asset_delete', { assetId, force: true })
    expect(forcedAssetDel.isError).toBe(false)

    // Control Panel tools
    await client.callTool('control_counter', { action: 'set', name: 'Lap', value: 12 })
    await client.callTool('control_counter', { action: 'inc', name: 'Lap' })
    await client.callTool('control_event_state', { action: 'set', group: 'Flag', value: 'SC' })
    await client.callTool('control_event_state', { action: 'set_color', group: 'Flag', option: 'SC', color: '#ffcc00' })
    await client.callTool('control_event_state', { action: 'set_obs_scene', group: 'Flag', option: 'SC', sceneName: 'Scene SC' })
    await client.callTool('control_timer', { action: 'configure', name: 'Quali', mode: 'countdown', durationMs: 720000 })
    await client.callTool('control_text_and_panel', { action: 'set_text', name: 'Headline', value: 'SAFETY CAR DEPLOYED' })
    const ctrl = await client.callTool('control_get_state')
    expect(ctrl.data.state.counters.Lap.value).toBe(13)
    expect(ctrl.data.state.eventStates.Flag.colors.SC).toBe('#ffcc00')
    expect(ctrl.data.state.eventStates.Flag.obsScenes.SC).toBe('Scene SC')
    expect(ctrl.data.state.texts.Headline.value).toBe('SAFETY CAR DEPLOYED')
    await client.callTool('control_event_state', { action: 'set_obs_scene', group: 'Flag', option: 'SC', sceneName: '' })
    const ctrlCleared = await client.callTool('control_get_state')
    expect(ctrlCleared.data.state.eventStates.Flag.obsScenes.SC).toBeUndefined()

    // Platform connector redaction & key preservation
    await Bun.write(
      join(tempDir, 'platform-config.json'),
      JSON.stringify({
        version: 2,
        tiktok: { enabled: false, username: 'f1id' },
        youtube: { enabled: false, apiKey: 'SUPER_SECRET_YT_KEY', videoId: 'abc', channelId: '' },
        stats: { pollIntervalMs: 30000 },
        notif: { displayMs: 4000, gapMs: 600, maxQueue: 20 },
        chatFormat: { tiktokTag: '[TT]', youtubeTag: '[YT]' },
        archive: { enabled: true },
      }),
    )
    const connGet = await client.callTool('platform_connector', { action: 'get' })
    expect(connGet.data.configV2.youtube.apiKey).toBe('***REDACTED***')
    expect(connGet.data.configV2.youtube.hasApiKey).toBe(true)

    const connCfg = await client.callTool('platform_connector', {
      action: 'configure',
      youtube: { enabled: true, apiKey: '***REDACTED***', videoId: 'xyz999' },
    })
    expect(connCfg.data.configV2.youtube.apiKey).toBe('***REDACTED***')
    const savedRaw = JSON.parse(await Bun.file(join(tempDir, 'platform-config.json')).text())
    expect(savedRaw.youtube.apiKey).toBe('SUPER_SECRET_YT_KEY')
    expect(savedRaw.youtube.videoId).toBe('xyz999')

    // F1 config manage
    const setTpl = await client.callTool('f1_config_manage', {
      target: 'templates',
      action: 'set',
      data: { startingGrid: { line: 'P{position} {driverName}' } },
    })
    expect(setTpl.isError).toBe(false)
    const getTpl = await client.callTool('f1_config_manage', { target: 'templates', action: 'get' })
    expect(getTpl.data.customFileExists).toBe(true)
    expect(getTpl.data.data.startingGrid.line).toBe('P{position} {driverName}')

    // Collection export & import zip round-trip
    const zipPath = join(tempDir, 'backup.zip')
    const exp = await client.callTool('collection_export', { outputPath: zipPath })
    expect(exp.isError).toBe(false)
    expect(exp.data.bytes).toBeGreaterThan(50)

    const imp = await client.callTool('collection_import', { filePath: zipPath, activate: false })
    expect(imp.isError).toBe(false)
    expect(imp.data.sceneCount).toBeGreaterThanOrEqual(2)
  })

  test('online HTTP bridge forwards SETTINGS_SECRET and supports Content-Length framing', async () => {
    const receivedAuth = []
    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        receivedAuth.push(req.headers.get('authorization'))
        if (url.pathname === '/api/health') {
          return Response.json({ status: 'ok' })
        }
        if (url.pathname === '/api/chat/dev-inject' && req.method === 'POST') {
          const body = await req.json()
          return Response.json({ success: true, echoed: body })
        }
        return Response.json({ ok: true })
      },
    })

    const onlineDir = await mkdtemp(join(tmpdir(), 'liveoverlay-mcp-online-'))
    await Bun.write(join(onlineDir, '.env'), 'SETTINGS_SECRET=top-secret-token\n')

    const clClient = new McpTestClient(
      {
        LIVEOVERLAY_ROOT: onlineDir,
        LIVEOVERLAY_URL: `http://127.0.0.1:${mockServer.port}`,
      },
      { contentLength: true },
    )
    try {
      const init = await clClient.request('initialize', { protocolVersion: '2025-03-26' })
      expect(init.result.serverInfo.name).toBe('liveoverlay')

      const injected = await clClient.callTool('chat_inject_test', {
        platform: 'tiktok',
        author: 'Setyo',
        message: '!12 keren anto',
      })
      expect(injected.isError).toBe(false)
      expect(injected.data.echoed.message).toBe('!12 keren anto')
      expect(receivedAuth).toContain('Bearer top-secret-token')
    } finally {
      await clClient.close()
      mockServer.stop(true)
      await rm(onlineDir, { recursive: true, force: true })
    }
  })
})
