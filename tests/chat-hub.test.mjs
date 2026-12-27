import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChatHub } from '../src/chat-hub.ts'
import { NotifQueue } from '../src/notif-queue.ts'

test('dedupe, monotonic sequence, bounded ring, and reset feed', () => {
  let writes = 0
  const joinNotif = new NotifQueue()
  const hub = new ChatHub({ capacity: 3, onChat: () => { writes++ }, joinNotif })
  assert.equal(hub.push({ platform: 'tiktok', id: '1', author: 'a', message: 'one' }).seq, 1)
  assert.equal(hub.push({ platform: 'tiktok', id: '1', author: 'a', message: 'one' }), null)
  for (const id of ['2', '3', '4', '5']) hub.push({ platform: 'youtube', id, author: 'b', message: id })
  assert.equal(writes, 5)
  assert.deepEqual(hub.since(0).items.map(item => item.seq), [3, 4, 5])
  assert.equal(hub.since(1).resetRequired, true)
  assert.deepEqual(hub.since(4).items.map(item => item.seq), [5])

  const withMeta = hub.push({
    platform: 'tiktok',
    id: '6',
    author: 'c',
    message: 'hi',
    avatar: 'https://example.com/a.jpg',
    badges: [{ type: 'mod', label: 'MOD' }],
  })
  assert.equal(withMeta.avatar, 'https://example.com/a.jpg')
  assert.deepEqual(withMeta.badges, [{ type: 'mod', label: 'MOD' }])

  hub.setTopViewers([
    { rank: 2, author: 'second', score: 200 },
    { rank: 1, author: 'first', score: 500, avatar: 'https://example.com/1.jpg' },
  ])
  assert.equal(hub.pushFollower({ platform: 'tiktok', id: 'f1', author: 'newbie' }).seq, 1)
  assert.equal(hub.pushFollower({ platform: 'tiktok', id: 'f1', author: 'newbie' }), null)
  assert.equal(hub.pushJoin({ platform: 'tiktok', id: 'j1', author: 'joiner1' }).seq, 1)
  assert.equal(hub.pushJoin({ platform: 'tiktok', id: 'j1', author: 'joiner1' }), null)

  const feed = hub.since(5)
  assert.deepEqual(feed.topViewers.map(v => v.author), ['first', 'second'])
  assert.equal(feed.followers.length, 1)
  assert.equal(feed.followers[0].author, 'newbie')
  assert.equal(feed.joinNotif.state, 'showing')
  assert.equal(feed.joinNotif.author, 'joiner1')
  joinNotif.stop()
})

test('ChatHub sets resetRequired when since > sequence (e.g. after server restart)', () => {
  const hub = new ChatHub()
  assert.equal(hub.since(450).resetRequired, true)
  hub.push({ id: 'a', platform: 'tiktok', author: 'A', message: 'hi' })
  const res = hub.since(450)
  assert.equal(res.resetRequired, true)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].id, 'a')
})

test('ChatHub removeMessages purges deleted items, bumps modVersion, and dismisses active NotifQueue card', () => {
  const changes = []
  const notif = new NotifQueue({ displayMs: 4000, gapMs: 600 })
  const hub = new ChatHub({
    notif,
    onChange: (reason) => changes.push(reason),
  })
  try {
    hub.push({ id: 'tw-1', platform: 'twitch', author: 'BadUser', authorId: 'u1', message: 'spam', authorColor: '#ff0000' })
    hub.push({ id: 'tw-2', platform: 'twitch', author: 'GoodUser', authorId: 'u2', message: 'nice' })
    assert.equal(notif.getSnapshot().author, 'BadUser')
    assert.equal(notif.getSnapshot().state, 'showing')

    const v0 = hub.getModerationVersion()
    assert.equal(hub.removeMessages({ platform: 'twitch', id: 'tw-1' }), true)
    assert.equal(hub.getModerationVersion(), v0 + 1)
    assert.equal(notif.getSnapshot().author, 'GoodUser')
    assert.equal(hub.since(2, 50, v0).resetRequired, true)
    assert.deepEqual(hub.since(2, 50, v0).items.map((it) => it.id), ['tw-2'])
    assert.ok(changes.includes('delete'))

    assert.equal(hub.removeMessages({ platform: 'twitch', clearAll: true }), true)
    assert.equal(hub.size, 0)
    assert.equal(notif.getSnapshot().state, 'idle')
  } finally {
    notif.stop()
  }
})
