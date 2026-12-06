import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotifQueue } from '../src/notif-queue.ts'

function clock() { let now = 0; const timers = []; return { now: () => now, setTimeout: (fn, ms) => timers.push({ fn, at: now + ms }), clearTimeout: () => {}, tick: (ms) => { now += ms; for (let i = timers.length - 1; i >= 0; i--) if (timers[i].at <= now) timers.splice(i, 1)[0].fn() } } }
const event = (seq, id = String(seq), extra = {}) => ({ seq, id, platform: 'tiktok', author: `a${seq}`, message: `m${seq}`, ts: 0, ...extra })

test('notification state, gap, overflow and retained text', () => {
  const fake = clock(); const queue = new NotifQueue({ displayMs: 1500, gapMs: 1, maxQueue: 2, ...fake })
  queue.push(event(1, '1', { avatar: 'https://example.com/1.png', badges: [{ type: 'sub', label: 'SUB' }] })); assert.equal(queue.getSnapshot().state, 'showing')
  assert.equal(queue.getSnapshot().avatar, 'https://example.com/1.png')
  assert.deepEqual(queue.getSnapshot().badges, [{ type: 'sub', label: 'SUB' }])
  queue.push(event(2)); queue.push(event(3)); queue.push(event(4))
  fake.tick(1500); assert.equal(queue.getSnapshot().state, 'idle'); assert.equal(queue.getSnapshot().author, 'a1'); assert.equal(queue.getSnapshot().avatar, 'https://example.com/1.png')
  fake.tick(300); assert.equal(queue.getSnapshot().seq, 3)
  assert.equal(queue.getSnapshot().queueLength, 1)
})

test('review steps through shown notifications and resumes live', () => {
  const fake = clock(); const queue = new NotifQueue({ displayMs: 1500, gapMs: 1, maxQueue: 5, ...fake })
  queue.push(event(1)); queue.push(event(2)); queue.push(event(3))
  fake.tick(1500); fake.tick(300) // notif 2 tampil
  fake.tick(1500); fake.tick(300) // notif 3 tampil
  assert.equal(queue.getSnapshot().seq, 3)

  const up = queue.step('up')
  assert.equal(up.reviewing, true)
  assert.equal(up.seq, 2)
  assert.equal(up.reviewIndex, 1)
  assert.equal(up.reviewTotal, 3)

  assert.equal(queue.step('up').seq, 1)
  assert.equal(queue.step('up').seq, 1, 'mentok di chat paling lama')
  assert.equal(queue.step('down').seq, 2)
  assert.equal(queue.step('down').seq, 3)

  queue.push(event(4))
  assert.equal(queue.getSnapshot().seq, 3, 'chat baru tidak menimpa review')
  assert.equal(queue.getSnapshot().queueLength, 1)

  const live = queue.step('down')
  assert.equal(live.reviewing, false)
  assert.equal(live.seq, 4, 'keluar review langsung menampilkan antrean')

  queue.push(event(5))
  assert.equal(queue.getSnapshot().queueLength, 1)
  const skipped = queue.step('down')
  assert.equal(skipped.reviewing, false)
  assert.equal(skipped.seq, 5, 'step down saat live memaksa chat antrean tampil tanpa tunggu jeda')
  assert.equal(skipped.queueLength, 0)
})

test('NotifQueue step("latest") jumps from REVIEW or queued backlog directly to newest chat', () => {
  let time = 1000
  let nextId = 1
  const timers = new Map()
  const q = new NotifQueue({
    displayMs: 4000,
    gapMs: 600,
    now: () => time,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  })

  q.push({ seq: 1, id: '1', platform: 'tiktok', author: 'A', message: 'msg1', ts: 1 })
  q.push({ seq: 2, id: '2', platform: 'tiktok', author: 'B', message: 'msg2', ts: 2 })
  q.push({ seq: 3, id: '3', platform: 'tiktok', author: 'C', message: 'msg3', ts: 3 })
  q.push({ seq: 4, id: '4', platform: 'tiktok', author: 'D', message: 'msg4', ts: 4 })

  // Enter review on msg1 while msg2..4 are queued
  q.step('up')
  assert.equal(q.getSnapshot().reviewing, true)
  assert.equal(q.getSnapshot().queueLength, 3)

  // Jump to latest: skips msg2..3 into history, shows msg4 live
  const snap = q.step('latest')
  assert.equal(snap.reviewing, false)
  assert.equal(snap.state, 'showing')
  assert.equal(snap.message, 'msg4')
  assert.equal(snap.queueLength, 0)
  assert.equal(snap.reviewTotal, 4)

  // Enter review with empty queue -> latest exits review to idle
  q.step('up')
  assert.equal(q.getSnapshot().reviewing, true)
  const exited = q.step('latest')
  assert.equal(exited.reviewing, false)
  assert.equal(exited.state, 'idle')
})
