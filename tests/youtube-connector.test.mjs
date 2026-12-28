import assert from 'node:assert/strict'
import { test } from 'node:test'
import { YouTubeConnector } from '../src/connectors/youtube.ts'

test('youtube api fallback respects safe >=5s poll floor, never calls search.list, deduplicates messages, and tracks quota', async () => {
  const receivedChats = []
  const urls = []
  const scheduledDelays = []
  let calls = 0

  const fakeFetch = async (url) => {
    const urlStr = String(url)
    urls.push(urlStr)
    if (urlStr.includes('youtube.com/@handle/live') || urlStr.includes('youtube.com/%40handle/live')) {
      return {
        ok: true,
        status: 200,
        text: async () => '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"vid12345678","isLive":true}};</script>',
      }
    }
    if (urlStr.includes('/videos')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            snippet: { title: 'Test Stream', channelTitle: 'Test Channel', channelId: 'ch1' },
            liveStreamingDetails: {
              concurrentViewers: '250',
              activeLiveChatId: 'chat_id_123',
            },
            statistics: { likeCount: '1500' },
          }],
        }),
      }
    }
    if (urlStr.includes('/liveChat/messages')) {
      calls++
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            // Intentionally below 5s to confirm connector clamps to safe floor (>=5000ms)
            pollingIntervalMillis: 1000,
            nextPageToken: 'page_token_2',
            items: [
              {
                id: 'msg_1',
                snippet: { publishedAt: '2026-11-10T00:00:01Z', displayMessage: 'Halo YouTube!' },
                authorDetails: {
                  channelId: 'UC_A',
                  displayName: 'UserA',
                  profileImageUrl: 'https://example.com/yt-avatar.jpg',
                  isChatModerator: true,
                  isChatSponsor: true,
                },
              },
              {
                id: 'msg_2',
                snippet: { publishedAt: '2026-11-10T00:00:02Z', displayMessage: 'Second chat' },
                authorDetails: { displayName: 'UserB' },
              },
            ],
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pollingIntervalMillis: 2000,
          nextPageToken: 'page_token_3',
          items: [
            {
              id: 'msg_2',
              snippet: { publishedAt: '2026-11-10T00:00:02Z', displayMessage: 'Second chat' },
              authorDetails: { displayName: 'UserB' },
            },
            {
              id: 'msg_3',
              snippet: { publishedAt: '2026-11-10T00:00:03Z', displayMessage: 'Third chat' },
              authorDetails: { displayName: 'UserC' },
            },
          ],
        }),
      }
    }
    return { ok: false, status: 404, text: async () => 'Not found' }
  }

  const timers = []
  const connector = new YouTubeConnector({
    onChat: (payload) => receivedChats.push(payload),
    fetchFn: fakeFetch,
    setTimeout: (fn, ms) => {
      scheduledDelays.push(ms)
      const entry = { fn, ms, canceled: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: (t) => {
      if (t) t.canceled = true
    },
  })

  try {
    connector.start({
      mode: 'api',
      apiKey: 'test-api-key',
      target: '@handle',
      pollIntervalMs: 60000,
      apiPollIntervalMs: 7000,
    })

    await new Promise((resolve) => setTimeout(resolve, 60))

    assert.equal(urls.some((u) => u.includes('/v3/search')), false, 'search.list (100 units) must never be called')
    assert.equal(receivedChats.length, 2)
    assert.equal(receivedChats[0].id, 'msg_1')
    assert.equal(receivedChats[0].author, 'UserA')
    assert.equal(receivedChats[0].authorId, 'UC_A')
    assert.equal(receivedChats[0].message, 'Halo YouTube!')
    assert.equal(receivedChats[0].avatar, 'https://example.com/yt-avatar.jpg')
    assert.deepEqual(receivedChats[0].badges, [
      { type: 'mod', label: 'MOD' },
      { type: 'sub', label: 'MEMBER' },
    ])

    // Chat timer scheduled after response must honor >= 5000ms (configured 7000ms floor)
    assert.ok(scheduledDelays.some((d) => d === 7000), `Expected 7000ms chat poll floor, got ${JSON.stringify(scheduledDelays)}`)

    const status = connector.getStatus()
    assert.equal(status.activeMode, 'api')
    assert.equal(status.running, true)
    assert.equal(status.isLive, true)
    assert.equal(status.resolvedVideoId, 'vid12345678')
    // 1 quota unit for videos.list + 5 quota units for liveChatMessages.list (+ optional 1 channel lookup)
    assert.equal(status.quotaUnitsUsedToday >= 6, true)
  } finally {
    connector.stop()
  }
})

test('youtube default innertube mode runs without apiKey, uses 0 quota, and ignores stale reload backlog', async () => {
  const chats = []
  const deletes = []
  const delays = []
  const nowMs = 1_700_000_100_000

  const fakeHtml = `
    <script>
      ytcfg.set({"INNERTUBE_API_KEY":"pub_it_key","INNERTUBE_CLIENT_VERSION":"2.20261201.00.00"});
      var ytInitialPlayerResponse = {"videoDetails":{"videoId":"vidIT123456","title":"Live Race","author":"F1 Ch","channelId":"UC_CH","isLive":true}};
      var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"continuations":[{"reloadContinuationData":{"continuation":"CONT_1"}}]}}}}}
    </script>
  `

  const fakeFetch = async (url, init) => {
    const u = String(url)
    assert.equal(init.credentials, 'omit')
    if (u.includes('youtube.com/watch?v=vidIT123456')) {
      return { ok: true, status: 200, text: async () => fakeHtml }
    }
    if (u.includes('/youtubei/v1/live_chat/get_live_chat')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          continuationContents: {
            liveChatContinuation: {
              continuations: [{ timedContinuationData: { continuation: 'CONT_2', timeoutMs: 3500 } }],
              actions: [
                {
                  addChatItemAction: {
                    item: {
                      liveChatTextMessageRenderer: {
                        id: 'stale_msg',
                        authorName: { simpleText: 'OldUser' },
                        timestampUsec: String((nowMs - 60_000) * 1000),
                        message: { runs: [{ text: 'Stale backlog' }] },
                      },
                    },
                  },
                },
                {
                  addChatItemAction: {
                    item: {
                      liveChatTextMessageRenderer: {
                        id: 'fresh_msg',
                        authorName: { simpleText: 'NewUser' },
                        timestampUsec: String(nowMs * 1000),
                        message: { runs: [{ text: 'Fresh live chat!' }] },
                      },
                    },
                  },
                },
                {
                  removeChatItemAction: { targetItemId: 'fresh_msg' },
                },
              ],
            },
          },
        }),
      }
    }
    return { ok: false, status: 404, text: async () => 'Not found' }
  }

  const connector = new YouTubeConnector({
    onChat: (c) => chats.push(c),
    onModerateDelete: (d) => deletes.push(d),
    fetchFn: fakeFetch,
    now: () => nowMs,
    setTimeout: (_fn, ms) => { delays.push(ms); return {} },
    clearTimeout: () => {},
  })

  try {
    connector.start({ target: 'vidIT123456', apiKey: '' })
    await new Promise((resolve) => setTimeout(resolve, 60))

    assert.equal(chats.length, 1)
    assert.equal(chats[0].id, 'fresh_msg')
    assert.deepEqual(deletes, [{ platform: 'youtube', id: 'fresh_msg' }])
    assert.ok(delays.includes(3500))

    const status = connector.getStatus()
    assert.equal(status.activeMode, 'innertube')
    assert.equal(status.quotaUnitsUsedToday, 0)
    assert.equal(status.isLive, true)
    assert.equal(status.lastError, null)
  } finally {
    connector.stop()
  }
})

test('youtube auto-fallback runs ONLY when apiKey is populated, never requires apiKey when empty', async () => {
  const timersNoKey = []
  let apiCalledNoKey = false
  const noKeyConnector = new YouTubeConnector({
    onChat: () => {},
    fetchFn: async (url) => {
      if (String(url).includes('googleapis.com')) apiCalledNoKey = true
      return { ok: false, status: 500, text: async () => 'Server error' }
    },
    setTimeout: (fn) => { timersNoKey.push(fn); return {} },
    clearTimeout: () => {},
  })

  try {
    noKeyConnector.start({ mode: 'innertube', target: 'vid12345678', apiKey: '', autoFallbackToApi: true })
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      const fn = timersNoKey.shift()
      if (fn) fn()
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(noKeyConnector.getStatus().activeMode, 'innertube')
    assert.equal(apiCalledNoKey, false)
    assert.equal(noKeyConnector.getStatus().lastError?.includes('API key'), false)
  } finally {
    noKeyConnector.stop()
  }

  const timersWithKey = []
  let apiCalledWithKey = false
  const withKeyConnector = new YouTubeConnector({
    onChat: () => {},
    fetchFn: async (url) => {
      if (String(url).includes('googleapis.com/youtube/v3/videos')) {
        apiCalledWithKey = true
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [{
              snippet: { title: 'Fallback Live', channelTitle: 'Ch' },
              liveStreamingDetails: { activeLiveChatId: 'lc_1', concurrentViewers: '10' },
            }],
          }),
        }
      }
      if (String(url).includes('googleapis.com/youtube/v3/liveChat/messages')) {
        return { ok: true, status: 200, json: async () => ({ pollingIntervalMillis: 7000, items: [] }) }
      }
      return { ok: false, status: 500, text: async () => 'InnerTube down' }
    },
    setTimeout: (fn) => { timersWithKey.push(fn); return {} },
    clearTimeout: () => {},
  })

  try {
    withKeyConnector.start({ mode: 'innertube', target: 'vid12345678', apiKey: 'AIzaValidKey', autoFallbackToApi: true })
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      const fn = timersWithKey.shift()
      if (fn) fn()
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(apiCalledWithKey, true)
    assert.equal(withKeyConnector.getStatus().activeMode, 'api')
    assert.equal(withKeyConnector.getStatus().isLive, true)
  } finally {
    withKeyConnector.stop()
  }
})

test('youtube innertube bootstraps from continuations[0], switches once to allChatContinuation, deduplicates, and filters stale reload backlog', async () => {
  const chats = []
  const sentContinuations = []
  const timers = []
  const nowMs = 1_700_000_200_000
  const stubToken = '0ofMyAMWGgAwAYIBDAgBGAAgACgBMAA4AKgBAQ%3D%3D'
  const allChatToken = 'ALL_CHAT_RELOAD_TOKEN_' + 'z'.repeat(60)

  const fakeHtml = `
    <script>
      ytcfg.set({"INNERTUBE_API_KEY":"pub_it_key","INNERTUBE_CLIENT_VERSION":"2.20261201.00.00"});
      var ytInitialPlayerResponse = {"videoDetails":{"videoId":"vidSW123456","title":"Live Switch","author":"F1 Ch","channelId":"UC_CH","isLive":true}};
      var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"header":{"liveChatHeaderRenderer":{"viewSelector":{"sortFilterSubMenuRenderer":{"subMenuItems":[{"title":"Top chat","continuation":{"reloadContinuationData":{"continuation":"${stubToken}"}}},{"title":"Live chat","continuation":{"reloadContinuationData":{"continuation":"${stubToken}"}}}]}}}},"continuations":[{"reloadContinuationData":{"continuation":"CONT_WATCH_RELOAD"}}]}}}}}
    </script>
  `

  const fakeFetch = async (url, init) => {
    const u = String(url)
    if (u.includes('youtube.com/watch?v=vidSW123456')) {
      return { ok: true, status: 200, text: async () => fakeHtml }
    }
    if (u.includes('/youtubei/v1/live_chat/get_live_chat')) {
      const body = JSON.parse(init.body)
      sentContinuations.push(body.continuation)
      if (body.continuation === 'CONT_WATCH_RELOAD') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            continuationContents: {
              liveChatContinuation: {
                header: {
                  liveChatHeaderRenderer: {
                    viewSelector: {
                      sortFilterSubMenuRenderer: {
                        subMenuItems: [
                          { title: 'Top chat', selected: true, continuation: { reloadContinuationData: { continuation: 'TOP_' + 't'.repeat(60) } } },
                          { title: 'Live chat', selected: false, continuation: { reloadContinuationData: { continuation: allChatToken } } },
                        ],
                      },
                    },
                  },
                },
                continuations: [{ timedContinuationData: { continuation: 'CONT_TOP_2', timeoutMs: 5000 } }],
                actions: [
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'stale_old_1',
                          authorName: { simpleText: 'OldUser' },
                          timestampUsec: String((nowMs - 60_000) * 1000),
                          message: { runs: [{ text: 'Stale top chat' }] },
                        },
                      },
                    },
                  },
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'fresh_top_1',
                          authorName: { simpleText: 'TopUser' },
                          timestampUsec: String(nowMs * 1000),
                          message: { runs: [{ text: 'Fresh top chat' }] },
                        },
                      },
                    },
                  },
                ],
              },
            },
          }),
        }
      }
      if (body.continuation === allChatToken) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            continuationContents: {
              liveChatContinuation: {
                header: {
                  liveChatHeaderRenderer: {
                    viewSelector: {
                      sortFilterSubMenuRenderer: {
                        subMenuItems: [
                          { title: 'Top chat', selected: false, continuation: { reloadContinuationData: { continuation: 'TOP_' + 't'.repeat(60) } } },
                          { title: 'Live chat', selected: true, continuation: { reloadContinuationData: { continuation: allChatToken } } },
                        ],
                      },
                    },
                  },
                },
                continuations: [{ timedContinuationData: { continuation: 'CONT_ALL_3', timeoutMs: 4000 } }],
                actions: [
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'fresh_top_1',
                          authorName: { simpleText: 'TopUser' },
                          timestampUsec: String(nowMs * 1000),
                          message: { runs: [{ text: 'Fresh top chat' }] },
                        },
                      },
                    },
                  },
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'stale_filtered_old',
                          authorName: { simpleText: 'OldFiltered' },
                          timestampUsec: String((nowMs - 45_000) * 1000),
                          message: { runs: [{ text: 'Old hidden msg' }] },
                        },
                      },
                    },
                  },
                  {
                    addChatItemAction: {
                      item: {
                        liveChatTextMessageRenderer: {
                          id: 'fresh_all_2',
                          authorName: { simpleText: 'AllUser' },
                          timestampUsec: String(nowMs * 1000),
                          message: { runs: [{ text: 'Fresh all chat!' }] },
                        },
                      },
                    },
                  },
                ],
              },
            },
          }),
        }
      }
      if (body.continuation === 'CONT_ALL_3') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            continuationContents: {
              liveChatContinuation: {
                continuations: [{ timedContinuationData: { continuation: 'CONT_ALL_4', timeoutMs: 4000 } }],
                actions: [],
              },
            },
          }),
        }
      }
    }
    return { ok: false, status: 404, text: async () => 'Not found' }
  }

  const connector = new YouTubeConnector({
    onChat: (c) => chats.push(c),
    fetchFn: fakeFetch,
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, canceled: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: (entry) => {
      if (entry) entry.canceled = true
    },
  })

  try {
    connector.start({ target: 'vidSW123456', apiKey: '' })
    await new Promise((resolve) => setTimeout(resolve, 40))

    // Trigger poll 2 (allChatToken)
    const poll2 = timers.find((t) => !t.canceled && t.ms <= 2000)
    assert.ok(poll2, 'Expected short <=2000ms timer to switch to allChatContinuation')
    poll2.canceled = true
    poll2.fn()
    await new Promise((resolve) => setTimeout(resolve, 40))

    // Trigger poll 3 (CONT_ALL_3)
    const poll3 = timers.find((t) => !t.canceled && t.ms === 4000)
    assert.ok(poll3, 'Expected 4000ms timer for CONT_ALL_3')
    poll3.canceled = true
    poll3.fn()
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.deepEqual(sentContinuations, ['CONT_WATCH_RELOAD', allChatToken, 'CONT_ALL_3'])
    assert.deepEqual(chats.map((c) => c.id), ['fresh_top_1', 'fresh_all_2'])
    assert.equal(connector.getStatus().lastError, null)
  } finally {
    connector.stop()
  }
})

test('youtube innertube uses adaptive fast polling on invalidationContinuationData and ignores LOGIN_REQUIRED stats refresh glitches', async () => {
  const chats = []
  const chatDelays = []
  const timers = []
  const nowMs = 1_700_000_300_000
  let htmlCalls = 0
  let pollCount = 0

  const liveHtml = `
    <script>
      ytcfg.set({"INNERTUBE_API_KEY":"pub_it_key","INNERTUBE_CLIENT_VERSION":"2.20261222.00.00"});
      var ytInitialPlayerResponse = {"videoDetails":{"videoId":"vidAD123456","title":"Adaptive","author":"Ch","channelId":"UC_CH","isLive":true}};
      var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"continuations":[{"reloadContinuationData":{"continuation":"CONT_BOOT"}}]}}}}}
    </script>
  `
  const glitchHtml = `<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>`

  const fakeFetch = async (url) => {
    const u = String(url)
    if (u.includes('youtube.com/watch?v=vidAD123456')) {
      htmlCalls++
      return { ok: true, status: 200, text: async () => (htmlCalls === 1 ? liveHtml : glitchHtml) }
    }
    if (u.includes('/youtubei/v1/live_chat/get_live_chat')) {
      pollCount++
      const actions = pollCount === 1
        ? [{
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                id: 'fast_1',
                authorName: { simpleText: 'FastUser' },
                timestampUsec: String(nowMs * 1000),
                message: { runs: [{ text: 'First fast chat' }] },
              },
            },
          },
        }]
        : []
      return {
        ok: true,
        status: 200,
        json: async () => ({
          continuationContents: {
            liveChatContinuation: {
              continuations: [{ invalidationContinuationData: { continuation: `CONT_${pollCount}`, timeoutMs: 10000 } }],
              actions,
            },
          },
        }),
      }
    }
    return { ok: false, status: 404, text: async () => 'Not found' }
  }

  const connector = new YouTubeConnector({
    onChat: (c) => chats.push(c),
    fetchFn: fakeFetch,
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, canceled: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: (entry) => {
      if (entry) entry.canceled = true
    },
  })

  try {
    connector.start({ target: 'vidAD123456', apiKey: '', pollIntervalMs: 10000 })
    await new Promise((resolve) => setTimeout(resolve, 30))

    // Run 4 more chat polls and record scheduled delays
    for (let i = 0; i < 4; i++) {
      const chatTimer = timers.find((t) => !t.canceled && t.ms < 10000)
      assert.ok(chatTimer, `Expected fast (<10000ms) chat timer on iteration ${i}`)
      chatDelays.push(chatTimer.ms)
      chatTimer.canceled = true
      chatTimer.fn()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const lastChatTimer = timers.find((t) => !t.canceled && t.ms < 10000)
    assert.ok(lastChatTimer, 'Expected 5th fast chat timer')
    chatDelays.push(lastChatTimer.ms)

    assert.deepEqual(chatDelays, [1200, 1500, 1500, 2000, 2500])

    // Trigger stats refresh that returns LOGIN_REQUIRED / isLive:false
    const statsTimer = timers.find((t) => !t.canceled && t.ms === 10000)
    assert.ok(statsTimer, 'Expected stats refresh timer')
    statsTimer.canceled = true
    statsTimer.fn()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Chat loop MUST remain alive & isLive must stay true
    assert.equal(connector.getStatus().isLive, true)
    assert.equal(connector.getStatus().running, true)
    assert.equal(lastChatTimer.canceled, false)
    assert.equal(chats.length, 1)
  } finally {
    connector.stop()
  }
})

test('youtube api mode handles 403 quota error gracefully without crashing', async () => {
  const fakeFetch = async () => ({
    ok: false,
    status: 403,
    text: async () => 'Quota exceeded',
  })

  const connector = new YouTubeConnector({
    onChat: () => {},
    fetchFn: fakeFetch,
    setTimeout: () => ({}),
    clearTimeout: () => {},
  })

  try {
    connector.start({
      mode: 'api',
      apiKey: 'bad-key',
      target: 'vid12345678',
    })

    await new Promise((resolve) => setTimeout(resolve, 50))
    const status = connector.getStatus()
    assert.equal(status.enabled, true)
    assert.equal(status.running, false)
    assert.ok(status.lastError?.includes('403'))
  } finally {
    connector.stop()
  }
})
