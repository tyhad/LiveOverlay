// Test integrasi overlay.html: resolusi state tak terdaftar -> fallback, toggle visible/invisible per state,
// dan arah transition per state. Menjalankan overlay.html utuh di jsdom (tanpa browser).
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const windows = []
after(() => windows.forEach(w => w.close())) // tutup timer jsdom/gsap supaya proses test selesai

function bootOverlay() {
  const html = fs.readFileSync(path.join(root, 'public/overlay.html'), 'utf8').replace(/<script src="[^"]*"><\/script>/g, '')
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window
  windows.push(w)
  w.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' })
  w.eval(fs.readFileSync(path.join(root, 'node_modules/gsap/dist/gsap.min.js'), 'utf8'))
  w.eval(fs.readFileSync(path.join(root, 'public/animation-engine.js'), 'utf8'))
  w.eval(fs.readFileSync(path.join(root, 'public/chat-format.js'), 'utf8'))
  w.eval(fs.readFileSync(path.join(root, 'public/text-binding.js'), 'utf8'))
  w.setInterval = () => 0
  w.setTimeout = () => 0
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
  w.eval(inline + '\nwindow.__h={renderScene,renderedElements,applyChatFeed,getElementActiveState,resolveChatText,resolveElementText,computeSceneNeeds,setControl:(v)=>{controlState=v},setChatIcons:(v)=>{chatIcons=v},setHidePlatformTags:(v)=>{hidePlatformTags=v},chatState:()=>({seq:chatFeedSeq,events:chatEvents.slice(),notif:chatNotif,effectiveNotif:getEffectiveNotifState()})}')
  const h = w.__h
  const api = {
    w,
    setState: v => h.setControl({ counters: {}, eventStates: { G: { value: v, options: [] } }, timers: {}, texts: {} }),
    render: scene => h.renderScene(scene),
    feed: (payload, initial = false) => h.applyChatFeed(payload, initial),
    chat: () => h.chatState(),
    rec: () => h.renderedElements.get('a'),
    node: () => w.document.getElementById('render-el-a'),
    vis: () => (w.document.getElementById('render-el-a').style.visibility || 'visible'),
    tl: () => w.AnimationEngine._timelineRegistry?.get?.('a')?.timeline,
    x: () => w.gsap.getProperty(w.document.getElementById('render-el-a'), 'x'),
  }
  return api
}

const makeScene = (patch = {}) => ({
  elements: [{
    id: 'a', x: 100, y: 100, width: 100, height: 50, type: 'shape', zIndex: 1, opacity: 1,
    stateBinding: { enabled: true, source: 'eventState', group: 'G', fallbackState: 'default' },
    stateTargets: { default: { x: 100 }, '1': { x: 100 }, '2': { x: 300 }, off: { opacity: 0, _visible: false } },
    animation: { enter: { sequence: [], loop: false }, transition: { sequence: [{ type: 'to', properties: ['x', 'opacity'], duration: 1, ease: 'none' }] } },
    ...patch,
  }],
})

test('state yang tidak punya target memakai target fallback', () => {
  const o = bootOverlay()
  o.setState('2'); o.render(makeScene())
  assert.equal(o.rec().currentState, '2')
  o.setState('9'); o.render(makeScene())
  assert.equal(o.rec().currentState, 'default') // dinormalisasi ke fallback
  o.tl()?.progress(1)
  assert.equal(o.x() + 100, 100) // sampai di target fallback (x=100)
})

test('pindah antar state yang sama-sama tidak terdaftar tidak memicu transition ulang', () => {
  const o = bootOverlay()
  o.setState('2'); o.render(makeScene())
  o.setState('7'); o.render(makeScene())
  o.tl()?.progress(1)
  const before = o.tl()
  o.setState('8'); o.render(makeScene())
  assert.equal(o.tl(), before)
})

test('masuk state invisible: tetap tampil selama transition, disembunyikan setelah selesai', () => {
  const o = bootOverlay()
  o.setState('2'); o.render(makeScene()); o.tl()?.progress(1)
  o.setState('off'); o.render(makeScene())
  const t = o.tl()
  assert.equal(o.vis(), 'visible')
  t.progress(0.5); o.render(makeScene()) // poll di tengah transition tidak boleh menyembunyikan
  assert.equal(o.vis(), 'visible')
  t.progress(1)
  assert.equal(o.vis(), 'hidden')
  o.render(makeScene())
  assert.equal(o.vis(), 'hidden')
})

test('kembali ke state visible: elemen tampil lebih dulu sebelum fade-in', () => {
  const o = bootOverlay()
  o.setState('off'); o.render(makeScene())
  assert.equal(o.vis(), 'hidden') // mount awal di state invisible
  o.setState('1'); o.render(makeScene())
  assert.equal(o.vis(), 'visible')
})

test('tanpa transition step: invisible langsung berlaku', () => {
  const o = bootOverlay()
  const noTransition = () => makeScene({ animation: { enter: { sequence: [], loop: false }, transition: { sequence: [] } } })
  o.setState('1'); o.render(noTransition())
  o.setState('off'); o.render(noTransition())
  assert.equal(o.vis(), 'hidden')
})

test('hidden manual selalu menang atas state visible', () => {
  const o = bootOverlay()
  o.setState('1'); o.render(makeScene({ hidden: true }))
  assert.equal(o.vis(), 'hidden')
  o.render(makeScene())
  assert.equal(o.vis(), 'visible')
})

test('loop enter dilanjutkan setelah pindah state tanpa transition step', () => {
  const o = bootOverlay()
  const withLoop = () => makeScene({ animation: {
    enter: { loop: false, sequence: [{ type: 'to', properties: { scale: 1.1 }, duration: 1, repeat: -1, yoyo: true }] },
    transition: { sequence: [] },
  } })
  o.setState('1'); o.render(withLoop())
  o.setState('2'); o.render(withLoop())
  const t = o.tl()
  assert.ok(t, 'timeline loop harus aktif setelah pindah state')
  assert.equal(t.getChildren()[0].repeat(), -1) // step loop (repeat tak hingga) berjalan lagi
})

// ─── Fase C5 — Chat Stack, Chat Notification, dan reload ─────────────────────

const chatEvent = (seq, platform, author, message, extra = {}) => ({ seq, id: `${platform}-${seq}`, platform, author, message, ts: seq * 1000, ...extra })
const idleNotif = { state: 'idle', seq: 0, author: '', message: '', platform: '', avatar: '', badges: [], showUntil: 0, queueLength: 0 }
const chatScene = (patch = {}) => makeScene({
  type: 'text',
  style: { text: '', fontSize: 20, color: '#ffffff' },
  animation: { enter: { sequence: [], loop: false }, transition: { sequence: [] } },
  ...patch,
})

test('chat stack: N baris terakhir, urut lama→baru, terbaru di bawah, dengan layout TikTok', () => {
  const o = bootOverlay()
  o.feed({
    seq: 3,
    items: [
      chatEvent(1, 'tiktok', 'alice', 'satu'),
      chatEvent(2, 'youtube', 'bob', 'dua', { avatar: 'https://example.com/bob.jpg', badges: [{ type: 'mod', label: 'MOD' }] }),
      chatEvent(3, 'tiktok', 'cara', 'tiga'),
    ],
    notif: idleNotif,
  })
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 2 } }))
  const items = o.node().querySelectorAll('.tt-chat-item')
  assert.equal(items.length, 2)
  assert.equal(items[0].querySelector('.tt-chat-platform-tag')?.textContent, '[YT]')
  assert.equal(items[0].querySelector('.tt-chat-badge--mod')?.textContent, 'MOD')
  assert.equal(items[0].querySelector('.tt-chat-author')?.textContent, 'bob')
  assert.equal(items[0].querySelector('.tt-chat-msg')?.textContent, 'dua')
  assert.equal(items[0].querySelector('.tt-chat-avatar img')?.getAttribute('src'), 'https://example.com/bob.jpg')
  assert.equal(items[1].querySelector('.tt-chat-author')?.textContent, 'cara')
  assert.equal(items[1].querySelector('.tt-chat-msg')?.textContent, 'tiga')
  assert.equal(o.chat().events.length, 3)
})

test('chat stack: batas lines dinormalisasi (1–30) dan fallback inisial avatar', () => {
  const o = bootOverlay()
  o.feed({
    seq: 2,
    items: [chatEvent(1, 'tiktok', 'alice', 'satu'), chatEvent(2, 'youtube', 'bob', 'dua')],
    notif: idleNotif,
  })
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 99 } }))
  const items = o.node().querySelectorAll('.tt-chat-item')
  assert.equal(items.length, 2)
  assert.equal(items[0].querySelector('.tt-chat-avatar-fallback')?.textContent, 'A')
  assert.equal(items[1].querySelector('.tt-chat-avatar-fallback')?.textContent, 'B')
})

test('chat notification: snapshot showing → idle mengubah state aktif elemen dengan avatar & badge', () => {
  const o = bootOverlay()
  const scene = () => chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'notif' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300, _visible: false } },
  })

  o.feed({
    seq: 1,
    items: [chatEvent(1, 'tiktok', 'alice', 'halo')],
    notif: {
      state: 'showing',
      seq: 1,
      author: 'alice',
      message: 'halo',
      platform: 'tiktok',
      avatar: 'https://example.com/alice.jpg',
      badges: [{ type: 'sub', label: 'SUB' }],
      showUntil: 1,
      queueLength: 0,
    },
  })
  o.render(scene())
  assert.equal(o.rec().currentState, 'showing')
  assert.equal(o.node().querySelectorAll('.tt-chat-item').length, 1)
  assert.equal(o.node().querySelector('.tt-chat-avatar img')?.getAttribute('src'), 'https://example.com/alice.jpg')
  assert.equal(o.node().querySelector('.tt-chat-badge--sub')?.textContent, 'SUB')
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'alice')
  assert.equal(o.node().querySelector('.tt-chat-msg')?.textContent, 'halo')

  o.feed({
    seq: 1,
    items: [],
    notif: {
      state: 'idle',
      seq: 1,
      author: 'alice',
      message: 'halo',
      platform: 'tiktok',
      avatar: 'https://example.com/alice.jpg',
      badges: [{ type: 'sub', label: 'SUB' }],
      showUntil: 0,
      queueLength: 0,
    },
  })
  o.render(scene())
  assert.equal(o.rec().currentState, 'idle')
  // Teks & avatar terakhir dipertahankan saat idle supaya animasi keluar tidak kosong.
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'alice')
  assert.equal(o.node().querySelector('.tt-chat-msg')?.textContent, 'halo')
})

test('scene lama dengan latestChatAuthor/latestChatMessage tetap render dari chat terbaru', () => {
  const o = bootOverlay()
  o.feed({
    seq: 2,
    items: [chatEvent(1, 'tiktok', 'alice', 'satu'), chatEvent(2, 'youtube', 'bob', 'dua')],
    notif: idleNotif,
  })

  o.render(chatScene({ textBinding: { enabled: true, source: 'platform', field: 'latestChatAuthor' } }))
  assert.equal(o.node().textContent, 'bob')

  o.render(chatScene({ textBinding: { enabled: true, source: 'platform', field: 'latestChatMessage' } }))
  assert.equal(o.node().textContent, 'dua')
})

test('dua scene/overlay yang dibuka bersamaan menampilkan notif yang sama', () => {
  const scene = () => chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'notif' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300, _visible: false } },
  })
  const payload = {
    seq: 1,
    items: [chatEvent(1, 'tiktok', 'alice', 'halo')],
    notif: { state: 'showing', seq: 1, author: 'alice', message: 'halo', platform: 'tiktok', showUntil: 1, queueLength: 0 },
  }
  const portrait = bootOverlay()
  const landscape = bootOverlay()
  portrait.feed(payload)
  landscape.feed(payload)
  portrait.render(scene())
  landscape.render(scene())
  assert.equal(portrait.rec().currentState, 'showing')
  assert.equal(landscape.rec().currentState, 'showing')
  assert.equal(portrait.node().textContent, landscape.node().textContent)
})

test('reload tidak memicu notif lama; chat baru berikutnya tetap tampil', () => {
  const o = bootOverlay()
  const scene = () => chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'notif' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300, _visible: false } },
  })

  o.feed({
    seq: 5,
    items: [chatEvent(5, 'tiktok', 'lama', 'sudah lewat')],
    notif: { state: 'showing', seq: 5, author: 'lama', message: 'sudah lewat', platform: 'tiktok', showUntil: 1, queueLength: 0 },
  }, true)
  o.render(scene())
  assert.equal(o.rec().currentState, 'idle') // snapshot showing lama disuppress saat load pertama

  o.feed({
    seq: 6,
    items: [chatEvent(6, 'youtube', 'baru', 'baru masuk')],
    notif: { state: 'showing', seq: 6, author: 'baru', message: 'baru masuk', platform: 'youtube', showUntil: 2, queueLength: 0 },
  })
  o.render(scene())
  assert.equal(o.rec().currentState, 'showing')
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'baru')
  assert.equal(o.node().querySelector('.tt-chat-msg')?.textContent, 'baru masuk')
})

test('platformTag jadi ikon inline kalau file ikon tersedia, platform lain tetap teks tag', () => {
  const o = bootOverlay()
  o.w.__h.setChatIcons({ tiktok: '/chat-icons/tiktok.ico', youtube: '' })
  o.feed({
    seq: 2,
    items: [chatEvent(1, 'tiktok', 'alice', 'satu'), chatEvent(2, 'youtube', 'bob', 'dua')],
    notif: idleNotif,
  })
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 5, template: '{platformTag} {author}: {message}' } }))

  const icons = o.node().querySelectorAll('.tt-chat-platform-icon')
  assert.equal(icons.length, 1)
  assert.equal(icons[0].getAttribute('src'), '/chat-icons/tiktok.ico')
  const items = o.node().querySelectorAll('.tt-chat-item')
  assert.equal(items[0].querySelector('.tt-chat-author')?.textContent, 'alice')
  assert.equal(items[1].querySelector('.tt-chat-platform-tag')?.textContent, '[YT]')
  assert.equal(items[1].querySelector('.tt-chat-author')?.textContent, 'bob')
})

test('review ▲/▼ memutar ulang animasi kemunculan walau state tetap showing', () => {
  const o = bootOverlay()
  const scene = () => chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'notif' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300 } },
    animation: {
      enter: { sequence: [{ type: 'to', properties: { opacity: 1 }, duration: 0.1, ease: 'none' }], loop: false },
      transition: { sequence: [{ type: 'to', properties: ['x'], duration: 1, ease: 'none' }] },
    },
  })

  o.feed({ seq: 2, items: [chatEvent(2, 'tiktok', 'bob', 'dua')], notif: { state: 'showing', seq: 2, author: 'bob', message: 'dua', platform: 'tiktok', showUntil: 1, queueLength: 0 } }, true)
  o.render(scene())
  o.feed({ seq: 3, items: [chatEvent(3, 'tiktok', 'cara', 'tiga')], notif: { state: 'showing', seq: 3, author: 'cara', message: 'tiga', platform: 'tiktok', showUntil: 2, queueLength: 0 } })
  o.render(scene())
  o.tl()?.progress(1)
  const live = o.tl()

  o.feed({ seq: 3, items: [], notif: { state: 'showing', seq: 2, author: 'bob', message: 'dua', platform: 'tiktok', showUntil: 0, queueLength: 0, reviewing: true, reviewIndex: 0, reviewTotal: 2 } })
  o.render(scene())

  assert.equal(o.rec().currentState, 'showing')
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'bob')
  assert.equal(o.node().querySelector('.tt-chat-msg')?.textContent, 'dua')
  const replayed = o.tl()
  assert.notEqual(replayed, live, 'transition kemunculan harus dibangun ulang saat review step')
  replayed.progress(1)
  assert.equal(o.x(), 0) // delta x ke target showing (x=100, baseline 100)
})
test('grup binding yang di-hide dari Control Panel menyembunyikan layer', () => {
  const o = bootOverlay()
  const state = (hiddenControls) => ({
    counters: {}, eventStates: { G: { value: '1', options: [] } }, timers: {}, texts: {}, hiddenControls,
  })

  o.w.__h.setControl(state({ 'eventState:G': true }))
  o.render(makeScene())
  assert.equal(o.vis(), 'hidden')

  o.w.__h.setControl(state({}))
  o.render(makeScene())
  assert.equal(o.vis(), 'visible')
})

test('override prefix/suffix dari Control Panel menimpa textBinding elemen', () => {
  const o = bootOverlay()
  o.w.__h.setControl({
    counters: { C: { value: 5, step: 1 } }, eventStates: {}, timers: {}, texts: {},
    textOverrides: { 'counter:C': { prefix: 'Q1 : ', suffix: ' pts' } },
  })
  const text = o.w.__h.resolveElementText({
    textBinding: { enabled: true, source: 'counter', group: 'C', prefix: 'Q3 : ', suffix: '' },
  })
  assert.equal(text, 'Q1 : 5 pts')
})

test('topViewers, followers, dan join live (Welcome {author} + joinNotif) merender dengan benar', () => {
  const o = bootOverlay()
  o.feed({
    seq: 1,
    items: [],
    notif: idleNotif,
    joinNotif: { state: 'showing', seq: 1, author: 'Budi', message: 'joined', platform: 'tiktok', showUntil: 1, queueLength: 0 },
    topViewers: [
      { rank: 1, author: 'Sultan', score: 1500, avatar: 'https://example.com/s.jpg', badges: [{ type: 'gifter', label: 'LV.20' }] },
      { rank: 2, author: 'RunnerUp', score: 800 },
    ],
    followers: [
      { seq: 1, id: 'f1', platform: 'tiktok', author: 'FollowerBaru' },
    ],
  })

  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'topViewers', lines: 5 } }))
  assert.equal(o.node().querySelectorAll('.tt-chat-item').length, 2)
  assert.equal(o.node().querySelector('.tt-chat-rank')?.textContent, '#1')
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'Sultan')
  assert.ok(o.node().querySelector('.tt-chat-msg')?.textContent.includes('pts'))

  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'followers', lines: 5 } }))
  assert.equal(o.node().querySelectorAll('.tt-chat-item').length, 1)
  assert.equal(o.node().querySelector('.tt-chat-author')?.textContent, 'FollowerBaru')
  assert.equal(o.node().querySelector('.tt-chat-msg')?.textContent, 'Followed')

  // Saat followers kosong, tidak boleh jatuh ke teks chatNotif
  o.feed({ seq: 2, items: [], notif: { state: 'showing', seq: 2, author: 'ChatUser', message: 'pesan notif', platform: 'tiktok', showUntil: 2, queueLength: 0 }, followers: [] })
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'followers', lines: 5, fallback: 'Belum ada follower' } }))
  assert.equal(o.node().textContent, 'Belum ada follower')

  o.render(chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'join', template: 'Welcome {author}' },
    stateBinding: { enabled: true, source: 'joinNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300, _visible: false } },
  }))
  assert.equal(o.rec().currentState, 'showing')
  assert.equal(o.node().textContent, 'Welcome Budi')
})

test('TEBAK PODIUM control text merender ikon platform dan warna akurasi hit/near/miss tanpa XSS', () => {
  const o = bootOverlay()
  o.w.__h.setChatIcons({ tiktok: '/chat-icons/tiktok.ico', youtube: '' })
  o.w.__h.setControl({
    counters: {},
    eventStates: { PODIUM_STATE: { value: 'RESOLVED', options: ['HIDDEN', 'OPEN', 'LOCKED', 'RESOLVED'] } },
    timers: {},
    texts: {
      'TEBAK PODIUM': {
        value: '🏆 PEMENANG TEBAK PODIUM · 4/10 pts\n\uE000tiktok\uE001 @budi_f1 · 22:53:14 WIB\n"!podium \uE002hit\uE003ANT\uE004 \uE002miss\uE003RUS\uE004 \uE002near\uE003VER\uE004"\nHasil: 1.ANT  2.VER  3.HAM',
      },
    },
    hiddenControls: {},
    textOverrides: {},
  })

  o.render(chatScene({
    textBinding: { enabled: true, source: 'text', group: 'TEBAK PODIUM' },
  }))

  const node = o.node()
  const img = node.querySelector('img')
  assert.ok(img, 'platform icon img should render')
  assert.equal(img.getAttribute('src'), '/chat-icons/tiktok.ico')

  const spans = [...node.querySelectorAll('span[data-podium-status]')]
  assert.equal(spans.length, 3)
  assert.equal(spans[0].dataset.podiumStatus, 'hit')
  assert.equal(spans[0].textContent, 'ANT')
  assert.equal(spans[1].dataset.podiumStatus, 'miss')
  assert.equal(spans[1].textContent, 'RUS')
  assert.equal(spans[2].dataset.podiumStatus, 'near')
  assert.equal(spans[2].textContent, 'VER')

  assert.equal(
    o.w.ChatFormat.stripIcons('\uE000tiktok\uE001 \uE002hit\uE003ANT\uE004', { tags: { tiktok: '[TT]' } }),
    '[TT] ANT',
  )
})

test('OBS lifecycle: outro one-shot enter timeline zero-flash, restart at t=0 on active, pause on inactive, stateBinding untouched', () => {
  const o = bootOverlay()
  const outroScene = () => ({
    elements: [
      {
        id: 'a', x: 115, y: 360, width: 850, height: 1200, type: 'text', zIndex: 1, opacity: 1,
        style: { text: 'Top Viewer', fontSize: 32, color: '#ff0000' },
        stateBinding: { enabled: false, source: 'chatNotif', fallbackState: 'idle' },
        animation: {
          enter: {
            loop: false,
            sequence: [
              { id: 'delay0', type: 'delay', duration: 6.33 },
              { id: 'q1', type: 'from', properties: { opacity: 0, scale: 0 }, duration: 0.5, ease: 'power1.inOut' },
              { id: 'delay2', type: 'delay', duration: 6.47 },
              { id: 'q3', type: 'to', properties: { opacity: 0, scale: 0 }, duration: 0.5, ease: 'power1.inOut' },
            ],
          },
          transition: { sequence: [] },
        },
      },
      {
        id: 'b', x: 10, y: 10, width: 100, height: 50, type: 'shape', zIndex: 2, opacity: 1,
        stateBinding: { enabled: true, source: 'eventState', group: 'G', fallbackState: 'default' },
        stateTargets: { default: { opacity: 1 } },
        animation: {
          enter: { loop: true, sequence: [{ type: 'to', properties: { scale: 1.2 }, duration: 1, ease: 'none' }] },
          transition: { sequence: [] },
        },
      },
    ],
  })

  o.setState('default')
  o.render(outroScene())

  const tlA = o.tl()
  const tlB = o.w.AnimationEngine.getTimeline('b')
  assert.ok(tlA && tlB)
  // Zero 1-frame flash: immediately at opacity 0, scale 0 and actively running
  assert.equal(o.w.gsap.getProperty(o.node(), 'opacity'), 0)
  assert.equal(o.w.gsap.getProperty(o.node(), 'scale'), 0)
  assert.equal(tlA.paused(), false)

  // Finish outro timeline -> permanently at opacity 0
  tlA.progress(1)
  assert.equal(o.w.gsap.getProperty(o.node(), 'opacity'), 0)

  // Switching to Outro in OBS fires obsSourceActiveChanged(true) -> restarts at t=0
  o.w.dispatchEvent(new o.w.CustomEvent('obsSourceActiveChanged', { detail: { active: true } }))
  assert.equal(tlA.paused(), false)
  assert.equal(tlA.time(), 0)
  tlA.time(6.83)
  assert.equal(o.w.gsap.getProperty(o.node(), 'opacity'), 1)
  tlA.time(13.8)
  assert.equal(o.w.gsap.getProperty(o.node(), 'opacity'), 0)

  // Switching away from Outro fires inactive/hidden -> pauses at t=0, stateBinding element untouched
  tlB.time(0.5)
  o.w.dispatchEvent(new o.w.CustomEvent('obsSourceActiveChanged', { detail: { active: false } }))
  o.w.dispatchEvent(new o.w.CustomEvent('obsSourceVisibleChanged', { detail: { visible: false } }))
  assert.equal(tlA.paused(), true)
  assert.equal(tlA.time(), 0)
  assert.equal(o.w.gsap.getProperty(o.node(), 'opacity'), 0)
  assert.equal(o.w.gsap.getProperty(o.node(), 'scale'), 0)
  assert.equal(tlB.paused(), false)
  assert.equal(tlB.time(), 0.5)

  // Rapid visible(true) + active(true) restarts cleanly once without resetting mid-flight
  o.w.dispatchEvent(new o.w.CustomEvent('obsSourceVisibleChanged', { detail: { visible: true } }))
  assert.equal(tlA.paused(), false)
  tlA.time(2)
  o.w.dispatchEvent(new o.w.CustomEvent('obsSourceActiveChanged', { detail: { active: true } }))
  assert.equal(tlA.time(), 2)

  // Mounting a scene when OBS already reported inactive starts non-stateBinding timeline paused at t=0
  const o2 = bootOverlay()
  o2.w.dispatchEvent(new o2.w.CustomEvent('obsSourceActiveChanged', { detail: { active: false } }))
  o2.render(outroScene())
  assert.equal(o2.tl().paused(), true)
  assert.equal(o2.tl().time(), 0)
})

test('computeSceneNeeds hanya mengaktifkan feed yang dipakai scene', () => {
  const o = bootOverlay()
  const needs = (scene) => ({ ...o.w.__h.computeSceneNeeds(scene) })

  assert.deepEqual(
    needs({
      elements: [
        { textBinding: { enabled: true, source: 'chat', field: 'topViewers' } },
        { textBinding: { enabled: true, source: 'chat', field: 'followers' } },
      ],
    }),
    { chat: true, f1Data: false, controlState: false, liveStats: false, platformConfig: true },
  )

  assert.deepEqual(
    needs({
      elements: [
        { textBinding: { enabled: true, source: 'chat', field: 'notif', displayStyle: 'f1Radio' } },
      ],
    }),
    { chat: true, f1Data: true, controlState: false, liveStats: false, platformConfig: true },
  )

  assert.deepEqual(
    needs({
      elements: [
        { textBinding: { enabled: true, source: 'chat', field: 'notif', displayStyle: 'ytGaming' } },
      ],
    }),
    { chat: true, f1Data: false, controlState: false, liveStats: false, platformConfig: true },
  )

  assert.deepEqual(
    needs({
      elements: [
        { textBinding: { enabled: true, source: 'text', group: 'TEBAK PODIUM' } },
        { stateBinding: { enabled: true, source: 'eventState', group: 'FLAG' } },
      ],
    }),
    { chat: false, f1Data: false, controlState: true, liveStats: false, platformConfig: true },
  )

  assert.deepEqual(
    needs({
      elements: [
        { textBinding: { enabled: true, source: 'platform', field: 'viewerCount' } },
      ],
    }),
    { chat: false, f1Data: false, controlState: false, liveStats: true, platformConfig: false },
  )
})

test('asset lokal: HTML bebas CDN eksternal dan seluruh file font lokal tersedia', () => {
  for (const rel of ['public/overlay.html', 'public/index.html', 'public/control.html']) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.equal(/cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com/.test(content), false, `${rel} masih mereferensikan CDN`)
  }
  const fontsCss = fs.readFileSync(path.join(root, 'public/fonts.css'), 'utf8')
  assert.equal(/https?:\/\//.test(fontsCss), false, 'fonts.css tidak boleh memuat URL eksternal')
  for (const family of ['Anton', 'Archivo', 'Racing Sans One', 'Titillium Web', 'Manrope', 'JetBrains Mono']) {
    assert.ok(fontsCss.includes(family), `fonts.css harus memuat ${family}`)
  }
  const refs = [...fontsCss.matchAll(/url\((\/fonts\/[^)]+\.woff2)\)/g)].map(m => m[1])
  assert.ok(refs.length >= 5)
  for (const ref of refs) {
    const full = path.join(root, 'public', ref.slice(1))
    assert.ok(fs.existsSync(full), `File font hilang: ${full}`)
    assert.ok(fs.statSync(full).size > 0, `File font kosong: ${full}`)
  }
})

test('chat notification ytGaming merender kartu gaming di overlay.html untuk member & mod YouTube', () => {
  const o = bootOverlay()
  const scene = () => chatScene({
    width: 600,
    height: 260,
    style: { text: '', fontSize: 20, color: '#ffffff' },
    textBinding: { enabled: true, source: 'chat', field: 'notif', displayStyle: 'ytGaming' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { x: 100 }, idle: { x: 300, _visible: false } },
  })

  o.feed({
    seq: 1,
    items: [chatEvent(1, 'youtube', '@pitpass_vip', 'Gas terus bang!', { badges: [{ type: 'sub', label: 'MEMBER' }] })],
    notif: {
      state: 'showing',
      seq: 1,
      author: '@pitpass_vip',
      message: 'Gas terus bang!',
      platform: 'youtube',
      badges: [{ type: 'sub', label: 'MEMBER' }],
      showUntil: 1,
      queueLength: 0,
    },
  })
  o.render(scene())
  assert.equal(o.rec().currentState, 'showing')
  assert.ok(o.node().querySelector('.ty-chat-slot'))
  const wrap = o.node().querySelector('.ty-chat-bubble-wrap')
  assert.ok(wrap)
  assert.equal(wrap.dataset.role, 'member')
  assert.equal(wrap.querySelector('.ty-chat-author')?.textContent, '@pitpass_vip')
  assert.equal(wrap.querySelector('.ty-chat-platform')?.textContent, 'MEMBER')
  assert.equal(wrap.querySelector('.ty-chat-message')?.textContent, 'Gas terus bang!')
})

test('inline rich-text markup: warna, bold/italic/u/s, bg pill nested, default plain text, & format uppercase', () => {
  const o = bootOverlay()
  const setText = (text) => o.w.__h.setControl({
    counters: {},
    eventStates: {},
    timers: {},
    texts: { TICKER: { value: text } },
    hiddenControls: {},
    textOverrides: {},
  })

  setText('[#FFD23F]SAFETY[/] [#0f0][b]OK[/b][/] [i]italic[/i] [u]under[/u] [s]strike[/s] [bg=#A855F7][#FFFFFF][b]1:18.421[/b][/][/bg]')
  o.render(chatScene({
    style: { text: '', fontSize: 20, fontWeight: '400', color: '#eeeeee' },
    textBinding: { enabled: true, source: 'text', group: 'TICKER' },
  }))

  const node = o.node()
  const colors = [...node.querySelectorAll('span[data-markup-color]')]
  assert.equal(colors[0].dataset.markupColor, '#ffd23f')
  assert.equal(colors[0].textContent, 'SAFETY')
  assert.equal(colors[1].dataset.markupColor, '#0f0')
  assert.equal(colors[1].dataset.markupBold, '1')
  assert.equal(colors[1].style.fontWeight, '700')
  assert.equal(colors[1].textContent, 'OK')

  assert.equal(node.querySelector('span[data-markup-italic]')?.textContent, 'italic')
  assert.equal(node.querySelector('span[data-markup-underline]')?.textContent, 'under')
  assert.equal(node.querySelector('span[data-markup-strike]')?.textContent, 'strike')

  const bgs = [...node.querySelectorAll('span[data-markup-bg]')]
  assert.equal(bgs.length, 1, 'consecutive nested segments share one pill wrapper')
  assert.equal(bgs[0].dataset.markupBg, '#a855f7')
  assert.equal(bgs[0].textContent, '1:18.421')
  const inner = bgs[0].querySelector('span[data-markup-color]')
  assert.equal(inner?.dataset.markupColor, '#ffffff')
  assert.equal(inner?.dataset.markupBold, '1')

  // Plain text inherits defaults without markup spans
  setText('Plain status line')
  o.render(chatScene({
    style: { text: '', fontSize: 20, fontWeight: '400', color: '#eeeeee' },
    textBinding: { enabled: true, source: 'text', group: 'TICKER' },
  }))
  assert.equal(o.node().querySelectorAll('[data-markup-color], [data-markup-bg], [data-markup-bold]').length, 0)
  assert.equal(o.node().textContent, 'Plain status line')

  // Case-insensitive tags survive format: 'uppercase'
  setText('[#ff4d4d][b]red flag[/b][/]')
  o.render(chatScene({
    style: { text: '', fontSize: 20, fontWeight: '400', color: '#eeeeee' },
    textBinding: { enabled: true, source: 'text', group: 'TICKER', format: 'uppercase' },
  }))
  const upperSpan = o.node().querySelector('span[data-markup-color]')
  assert.equal(upperSpan?.dataset.markupColor, '#ff4d4d')
  assert.equal(upperSpan?.dataset.markupBold, '1')
  assert.equal(upperSpan?.textContent, 'RED FLAG')
})

test('inline rich-text markup: tag tak dikenal/tak tertutup tetap literal & aman dari XSS', () => {
  const o = bootOverlay()
  o.w.__h.setControl({
    counters: {},
    eventStates: {},
    timers: {},
    texts: {
      SAFE: { value: '[TT] [P1] [+0.42s] [b]unclosed [#FFD23F]<img src=x onerror=alert(1)>[/] [#123;background:red]bad[/]' },
    },
    hiddenControls: {},
    textOverrides: {},
  })
  o.render(chatScene({
    textBinding: { enabled: true, source: 'text', group: 'SAFE' },
  }))

  const node = o.node()
  assert.equal(node.querySelector('img'), null, 'HTML injection must never create elements')
  assert.ok(node.textContent.includes('[TT] [P1] [+0.42s] [b]unclosed '))
  assert.ok(node.textContent.includes('<img src=x onerror=alert(1)>'))
  assert.ok(node.textContent.includes('[#123;background:red]bad[/]'))
  assert.equal(node.querySelectorAll('span[data-markup-color]').length, 1)
  assert.equal(node.querySelector('span[data-markup-color]')?.dataset.markupColor, '#ffd23f')
})

test('inline rich-text markup: chat penonton tetap diproteksi dari markup injection', () => {
  const o = bootOverlay()
  o.feed({
    seq: 1,
    items: [chatEvent(1, 'tiktok', 'spammer', '[#ff0000][b]SPAM[/b][/]')],
    joinNotif: { state: 'showing', seq: 1, author: '[#00ff00]hacker[/]', message: '', platform: 'tiktok', showUntil: 1, queueLength: 0, reviewing: false },
  })

  // source: 'chat' join
  o.render(chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'join', template: 'Welcome {author}' },
  }))
  assert.equal(o.node().querySelectorAll('[data-markup-color], [data-markup-bold]').length, 0)
  assert.ok(o.node().textContent.includes('[#00ff00]hacker[/]'))

  // source: 'chat' marquee
  o.render(chatScene({
    marquee: { enabled: true, speed: 80, gap: 40, direction: 'rtl' },
    textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 1, template: '{message}' },
  }))
  assert.equal(o.node().querySelectorAll('[data-markup-color], [data-markup-bold]').length, 0)
  assert.ok(o.node().textContent.includes('[#ff0000][b]SPAM[/b][/]'))

  // legacy latestChatMessage
  o.render(chatScene({
    marquee: { enabled: false },
    textBinding: { enabled: true, source: 'platform', field: 'latestChatMessage' },
  }))
  assert.equal(o.node().querySelectorAll('[data-markup-color], [data-markup-bold]').length, 0)
  assert.equal(o.node().textContent, '[#ff0000][b]SPAM[/b][/]')
})

test('inline rich-text markup: berjalan di Marquee & Scroll dan stripMarkup membersihkan tag', () => {
  const o = bootOverlay()
  o.w.__h.setControl({
    counters: {},
    eventStates: {},
    timers: {},
    texts: {
      FEED: { value: 'P1 [#3671C6][b]VER[/b][/] • [bg=#E10600][#FFFFFF]SOFT[/][/bg]' },
    },
    hiddenControls: {},
    textOverrides: {},
  })

  // Marquee
  o.render(chatScene({
    width: 600,
    height: 60,
    marquee: { enabled: true, speed: 80, gap: 40, direction: 'rtl' },
    textBinding: { enabled: true, source: 'text', group: 'FEED' },
  }))
  const marqueeTrack = o.node().querySelector('.marquee-track')
  assert.ok(marqueeTrack, 'marquee track should exist')
  assert.ok(marqueeTrack.querySelector('span[data-markup-color="#3671c6"]'))
  assert.ok(marqueeTrack.querySelector('span[data-markup-bg="#e10600"]'))
  assert.ok(marqueeTrack.querySelector('span[data-markup-bold="1"]'))

  // Scroll
  o.render(chatScene({
    width: 600,
    height: 120,
    marquee: { enabled: false },
    scroll: { enabled: true, speed: 60, gap: 30, direction: 'up', yoyo: false },
    textBinding: { enabled: true, source: 'text', group: 'FEED' },
  }))
  const scrollTrack = o.node().querySelector('.scroll-track')
  assert.ok(scrollTrack, 'scroll track should exist')
  assert.ok(scrollTrack.querySelector('span[data-markup-color="#3671c6"]'))
  assert.ok(scrollTrack.querySelector('span[data-markup-bg="#e10600"]'))

  assert.equal(
    o.w.ChatFormat.stripMarkup('P1 [#3671C6][b]VER[/b][/] • [bg=#E10600][#FFFFFF]SOFT[/][/bg]'),
    'P1 VER • SOFT',
  )
})

test('control.html memuat /chat-format.js dan menampilkan elemen live preview teks', () => {
  const controlHtml = fs.readFileSync(path.join(root, 'public/control.html'), 'utf8')
  assert.ok(controlHtml.includes('<script src="/chat-format.js"></script>'))
  assert.ok(controlHtml.includes('.text-preview'))
  assert.ok(controlHtml.includes('data-text-preview'))
  assert.equal(/https?:\/\/(?:cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)/.test(controlHtml), false)
})

test('static text merender style.lineHeight (px untuk > 4 dan unitless untuk <= 4)', () => {
  const o = bootOverlay()
  o.render(chatScene({
    style: { text: 'ROW 1\nROW 2', fontSize: 22, lineHeight: 29, color: '#EFF1F4' },
  }))
  assert.equal(o.node().firstElementChild.style.lineHeight, '29px')

  o.render(chatScene({
    style: { text: 'ROW 1\nROW 2', fontSize: 17, lineHeight: 1.45, color: '#EFF1F4' },
  }))
  assert.equal(o.node().firstElementChild.style.lineHeight, '1.45')

  o.render(chatScene({
    style: { text: 'ROW 1\nROW 2', fontSize: 17, color: '#EFF1F4' },
  }))
  assert.equal(o.node().firstElementChild.style.lineHeight, '')
})

test('multi-chat twitch: badge vip, authorColor, inline emote runs tanpa XSS, highlight, hidePlatformTags, platformFilter, dan statusTwitch', () => {
  const o = bootOverlay()
  o.feed({
    seq: 2,
    modVersion: 0,
    items: [
      chatEvent(1, 'tiktok', 'tt_user', 'Halo TikTok'),
      chatEvent(2, 'twitch', 'tw_vip', 'Mantap Kappa', {
        authorColor: '#9146ff',
        badges: [{ type: 'vip', label: 'VIP' }],
        runs: [
          { type: 'text', text: 'Mantap ' },
          { type: 'emote', id: '25', name: 'Kappa', url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0' },
        ],
        kind: 'bits',
        highlight: { label: 'BITS', amountText: '100 Bits', accentColor: '#a855f7' },
      }),
    ],
    notif: {
      state: 'showing',
      seq: 2,
      author: 'tw_vip',
      authorColor: '#9146ff',
      message: 'Mantap Kappa',
      platform: 'twitch',
      badges: [{ type: 'vip', label: 'VIP' }],
      showUntil: 2,
      queueLength: 0,
    },
    status: {
      tiktok: { enabled: false, running: false, isLive: false },
      youtube: { enabled: false, running: false, isLive: false },
      twitch: { enabled: true, running: true, isLive: true },
    },
  })

  // platformFilter: twitch hanya menampilkan chat Twitch
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 5, platformFilter: 'twitch' } }))
  const items = o.node().querySelectorAll('.tt-chat-item')
  assert.equal(items.length, 1)
  assert.equal(items[0].querySelector('.tt-chat-platform-tag')?.textContent, '[TW]')
  assert.equal(items[0].querySelector('.tt-chat-badge--vip')?.textContent, 'VIP')
  assert.equal(items[0].querySelector('.tt-chat-highlight')?.textContent, 'BITS · 100 Bits')
  assert.equal(items[0].querySelector('.tt-chat-emote')?.getAttribute('src'), 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0')
  assert.equal(items[0].querySelector('.tt-chat-author')?.style.color, 'rgb(145, 70, 255)')

  // hidePlatformTags menyembunyikan tag platform (kepatuhan simulcasting Twitch)
  o.w.__h.setHidePlatformTags(true)
  o.render(chatScene({ textBinding: { enabled: true, source: 'chat', field: 'stack', lines: 5, platformFilter: 'all' } }))
  assert.equal(o.node().querySelectorAll('.tt-chat-platform-tag, .tt-chat-platform-icon').length, 0)

  // statusTwitch field binding
  assert.equal(o.w.__h.resolveElementText({
    textBinding: { enabled: true, source: 'platform', field: 'statusTwitch' },
  }), 'LIVE')

  // notif dengan platformFilter youtube harus tetap idle saat notif aktif berasal dari twitch
  o.render(chatScene({
    textBinding: { enabled: true, source: 'chat', field: 'notif', platformFilter: 'youtube' },
    stateBinding: { enabled: true, source: 'chatNotif', fallbackState: 'idle' },
    stateTargets: { showing: { opacity: 1 }, idle: { opacity: 0, _visible: false } },
  }))
  assert.equal(o.rec().currentState, 'idle')

  // Reset buffer via modVersion change / resetRequired drops deleted messages
  o.feed({ seq: 2, modVersion: 1, resetRequired: true, items: [chatEvent(1, 'tiktok', 'tt_user', 'Halo TikTok')] })
  assert.equal(o.chat().events.length, 1)
  assert.equal(o.chat().events[0].platform, 'tiktok')
})
