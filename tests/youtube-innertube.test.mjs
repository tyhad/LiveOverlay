import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fetchYouTubeLivePageAnonymous,
  parseYouTubeLivePageHtml,
  parseYouTubeTarget,
} from '../src/connectors/youtube-target.ts'
import { argbIntToHex, parseInnerTubeActions } from '../src/connectors/youtube-innertube.ts'

test('parseYouTubeTarget accepts handles, video IDs, channel IDs, and URLs', () => {
  assert.deepEqual(parseYouTubeTarget('dQw4w9WgXcQ'), { kind: 'video', videoId: 'dQw4w9WgXcQ' })
  assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=share'), { kind: 'video', videoId: 'dQw4w9WgXcQ' })
  assert.deepEqual(parseYouTubeTarget('https://youtu.be/dQw4w9WgXcQ'), { kind: 'video', videoId: 'dQw4w9WgXcQ' })
  assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/live/dQw4w9WgXcQ?si=abc'), { kind: 'video', videoId: 'dQw4w9WgXcQ' })
  assert.deepEqual(parseYouTubeTarget('https://studio.youtube.com/video/dQw4w9WgXcQ/livestreaming'), { kind: 'video', videoId: 'dQw4w9WgXcQ' })
  assert.deepEqual(parseYouTubeTarget('@F1StudioID'), { kind: 'handle', handle: '@F1StudioID' })
  assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/@F1StudioID/live'), { kind: 'handle', handle: '@F1StudioID' })
  assert.deepEqual(parseYouTubeTarget('UC1234567890123456789012'), { kind: 'channel', channelId: 'UC1234567890123456789012' })
  assert.deepEqual(parseYouTubeTarget('https://www.youtube.com/channel/UC1234567890123456789012/live'), { kind: 'channel', channelId: 'UC1234567890123456789012' })
  assert.deepEqual(parseYouTubeTarget('MyChannelName'), { kind: 'handle', handle: '@MyChannelName' })
  assert.equal(parseYouTubeTarget('   '), null)
})

test('fetchYouTubeLivePageAnonymous enforces credentials:omit, strips cookies, and prefers continuations[0] over stub viewSelector tokens', async () => {
  let capturedInit = null
  let capturedUrl = ''
  const stubToken = '0ofMyAMWGgAwAYIBDAgBGAAgACgBMAA4AKgBAQ%3D%3D'
  const realReloadToken = 'RELOAD_CONT_TOKEN_192'
  const fakeHtml = `
    <html><script>
      ytcfg.set({"INNERTUBE_API_KEY":"AIzaTestPublicKey","INNERTUBE_CLIENT_VERSION":"2.20261201.00.00"});
      var ytInitialPlayerResponse = {"videoDetails":{"videoId":"abcDEF12345","title":"F1 Watchalong","author":"F1 Studio","channelId":"UC1234567890123456789012","isLive":true,"isLiveContent":true}};
      var ytInitialData = {
        "contents": {
          "twoColumnWatchNextResults": {
            "results": {
              "results": {
                "contents": [
                  {
                    "videoPrimaryInfoRenderer": {
                      "viewCount": {
                        "videoViewCountRenderer": {
                          "viewCount": { "runs": [{ "text": "1,234" }, { "text": " watching now" }] }
                        }
                      }
                    }
                  }
                ]
              }
            },
            "conversationBar": {
              "liveChatRenderer": {
                "header": {
                  "liveChatHeaderRenderer": {
                    "viewSelector": {
                      "sortFilterSubMenuRenderer": {
                        "subMenuItems": [
                          { "title": "Top chat", "continuation": { "reloadContinuationData": { "continuation": "${stubToken}" } } },
                          { "title": "Live chat", "continuation": { "reloadContinuationData": { "continuation": "${stubToken}" } } }
                        ]
                      }
                    }
                  }
                },
                "continuations": [
                  { "reloadContinuationData": { "continuation": "${realReloadToken}" } }
                ]
              }
            }
          }
        }
      };
    </script></html>
  `

  const fakeFetch = async (url, init) => {
    capturedUrl = String(url)
    capturedInit = init
    return {
      ok: true,
      status: 200,
      text: async () => fakeHtml,
    }
  }

  const info = await fetchYouTubeLivePageAnonymous({ kind: 'handle', handle: '@F1StudioID' }, fakeFetch)
  assert.equal(capturedUrl, 'https://www.youtube.com/@F1StudioID/live')
  assert.equal(capturedInit.credentials, 'omit')
  assert.equal(capturedInit.cache, 'no-store')
  assert.equal(new Headers(capturedInit.headers).get('cookie'), null)
  assert.equal(new Headers(capturedInit.headers).get('authorization'), null)

  assert.equal(info.apiKey, 'AIzaTestPublicKey')
  assert.equal(info.clientVersion, '2.20261201.00.00')
  assert.equal(info.videoId, 'abcDEF12345')
  assert.equal(info.isLive, true)
  assert.equal(info.viewerCount, 1234)
  assert.equal(info.initialContinuation, realReloadToken)

  // When continuations is absent, reject 44-char stub tokens
  const stubOnlyInfo = parseYouTubeLivePageHtml(`
    <script>var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"header":{"liveChatHeaderRenderer":{"viewSelector":{"sortFilterSubMenuRenderer":{"subMenuItems":[{"title":"Top chat","continuation":{"reloadContinuationData":{"continuation":"${stubToken}"}}},{"title":"Live chat","continuation":{"reloadContinuationData":{"continuation":"${stubToken}"}}}]}}}}}}}}};</script>
  `)
  assert.equal(stubOnlyInfo.initialContinuation, null)

  // When continuations is absent, allow a full-length (>60 char) Live chat fallback token
  const longFallbackToken = 'FULL_LIVE_CHAT_TOKEN_' + 'x'.repeat(60)
  const fallbackInfo = parseYouTubeLivePageHtml(`
    <script>var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"conversationBar":{"liveChatRenderer":{"header":{"liveChatHeaderRenderer":{"viewSelector":{"sortFilterSubMenuRenderer":{"subMenuItems":[{"title":"Top chat","continuation":{"reloadContinuationData":{"continuation":"${stubToken}"}}},{"title":"Live chat","continuation":{"reloadContinuationData":{"continuation":"${longFallbackToken}"}}}]}}}}}}}}};</script>
  `)
  assert.equal(fallbackInfo.initialContinuation, longFallbackToken)

  const offlineInfo = parseYouTubeLivePageHtml(
    '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"abcDEF12345","isLive":false,"isUpcoming":true}};</script>',
  )
  assert.equal(offlineInfo.isLive, false)
  assert.equal(offlineInfo.isUpcoming, true)

  // LOGIN_REQUIRED HTML: empty videoDetails, intact ytInitialData
  const loginRequiredInfo = parseYouTubeLivePageHtml(`
    <html><head><link rel="canonical" href="https://www.youtube.com/watch?v=sigLIVE1234" /></head><script>
      ytcfg.set({"INNERTUBE_API_KEY":"pub_key","INNERTUBE_CLIENT_VERSION":"2.20261222.00.00"});
      var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}};
      var ytInitialData = {
        "currentVideoEndpoint": { "watchEndpoint": { "videoId": "sigLIVE1234" } },
        "contents": {
          "twoColumnWatchNextResults": {
            "results": {
              "results": {
                "contents": [
                  {
                    "videoPrimaryInfoRenderer": {
                      "title": { "runs": [{ "text": "F1 Watchalong Live" }] },
                      "viewCount": { "videoViewCountRenderer": { "isLive": true, "viewCount": { "runs": [{ "text": "456" }] } } }
                    }
                  },
                  {
                    "videoSecondaryInfoRenderer": {
                      "owner": {
                        "videoOwnerRenderer": {
                          "title": { "runs": [{ "text": "F1 Studio" }] },
                          "navigationEndpoint": { "browseEndpoint": { "browseId": "UC1234567890123456789012" } }
                        }
                      }
                    }
                  }
                ]
              }
            },
            "conversationBar": {
              "liveChatRenderer": {
                "isReplay": false,
                "continuations": [{ "reloadContinuationData": { "continuation": "${longFallbackToken}" } }]
              }
            }
          }
        }
      };
    </script></html>
  `)
  assert.equal(loginRequiredInfo.videoId, 'sigLIVE1234')
  assert.equal(loginRequiredInfo.isLive, true)
  assert.equal(loginRequiredInfo.title, 'F1 Watchalong Live')
  assert.equal(loginRequiredInfo.channelTitle, 'F1 Studio')
  assert.equal(loginRequiredInfo.channelId, 'UC1234567890123456789012')
  assert.equal(loginRequiredInfo.initialContinuation, longFallbackToken)

  // Replay stream under LOGIN_REQUIRED must NOT be treated as live
  const loginRequiredReplay = parseYouTubeLivePageHtml(`
    <script>
      var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};
      var ytInitialData = {
        "currentVideoEndpoint": { "watchEndpoint": { "videoId": "repLIVE1234" } },
        "contents": { "twoColumnWatchNextResults": { "conversationBar": { "liveChatRenderer": { "isReplay": true, "continuations": [{ "reloadContinuationData": { "continuation": "${longFallbackToken}" } }] } } } }
      };
    </script>
  `)
  assert.equal(loginRequiredReplay.videoId, 'repLIVE1234')
  assert.equal(loginRequiredReplay.isLive, false)
})

test('parseInnerTubeActions parses text, custom emoji runs, badges, super chat, sticker, membership, gift, timeoutMs, and deletes', () => {
  assert.equal(argbIntToHex(0xffe62117), '#e62117')

  const allChatToken = 'ALL_CHAT_RELOAD_TOKEN_' + 'a'.repeat(60)
  const payload = {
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
        continuations: [
          { timedContinuationData: { continuation: 'NEXT_CONT', timeoutMs: 4200 } },
        ],
        actions: [
          {
            addChatItemAction: {
              item: {
                liveChatTextMessageRenderer: {
                  id: 'it_1',
                  authorName: { simpleText: 'ModMember' },
                  authorExternalChannelId: 'UC_MOD_1',
                  timestampUsec: '1700000005000000',
                  authorPhoto: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }] },
                  authorBadges: [
                    { liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' }, tooltip: 'Moderator' } },
                    { liveChatAuthorBadgeRenderer: { tooltip: 'Member (6 months)', customThumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/member.png' }] } } },
                  ],
                  message: {
                    runs: [
                      { text: 'Gaspol ' },
                      {
                        emoji: {
                          emojiId: 'UCcustom/emote1',
                          isCustomEmoji: true,
                          shortcuts: [':ferrari:'],
                          image: { thumbnails: [{ url: 'https://yt3.ggpht.com/ferrari.png' }] },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            addChatItemAction: {
              item: {
                liveChatPaidMessageRenderer: {
                  id: 'it_sc',
                  authorName: { simpleText: 'SultanSC' },
                  timestampUsec: '1700000006000000',
                  purchaseAmountText: { simpleText: 'Rp 50.000' },
                  headerBackgroundColor: 0xffffb300,
                  message: { runs: [{ text: 'Forza Ferrari!' }] },
                },
              },
            },
          },
          {
            addChatItemAction: {
              item: {
                liveChatPaidStickerRenderer: {
                  id: 'it_st',
                  authorName: { simpleText: 'StickerFan' },
                  timestampUsec: '1700000007000000',
                  purchaseAmountText: { simpleText: '$5.00' },
                  moneyChipBackgroundColor: 0xff00e5ff,
                  sticker: {
                    accessibility: { accessibilityData: { label: 'Cheering car' } },
                    thumbnails: [{ url: 'https://lh3.googleusercontent.com/sticker.png' }],
                  },
                },
              },
            },
          },
          {
            addChatItemAction: {
              item: {
                liveChatMembershipItemRenderer: {
                  id: 'it_mem',
                  authorName: { simpleText: 'NewMem' },
                  timestampUsec: '1700000008000000',
                  headerPrimaryText: { runs: [{ text: 'Member for ' }, { text: '3 months' }] },
                  message: { runs: [{ text: 'Mantap bang!' }] },
                },
              },
            },
          },
          {
            addChatItemAction: {
              item: {
                liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
                  id: 'it_gift',
                  timestampUsec: '1700000009000000',
                  header: {
                    liveChatSponsorshipsHeaderRenderer: {
                      authorName: { simpleText: 'GifterYT' },
                      primaryText: { runs: [{ text: 'Gifted 5 memberships' }] },
                    },
                  },
                },
              },
            },
          },
          {
            removeChatItemAction: { targetItemId: 'it_1' },
          },
          {
            removeChatItemByAuthorAction: { externalChannelId: 'UC_SPAM' },
          },
        ],
      },
    },
  }

  const parsed = parseInnerTubeActions(payload, 1700000010000)
  assert.equal(parsed.ended, false)
  assert.equal(parsed.nextContinuation, 'NEXT_CONT')
  assert.equal(parsed.continuationType, 'timed')
  assert.equal(parsed.allChatContinuation, allChatToken)
  assert.equal(parsed.timeoutMs, 4200)

  // invalidationContinuationData + empty emojiId must preserve shortcut label and classify type
  const invParsed = parseInnerTubeActions({
    continuationContents: {
      liveChatContinuation: {
        continuations: [{ invalidationContinuationData: { continuation: 'INV_CONT', timeoutMs: 10000 } }],
        actions: [
          {
            addChatItemAction: {
              item: {
                liveChatTextMessageRenderer: {
                  id: 'it_empty_emoji',
                  authorName: { simpleText: 'EmojiUser' },
                  timestampUsec: '1700000005000000',
                  message: {
                    runs: [
                      { emoji: { emojiId: '', isCustomEmoji: false, shortcuts: [':wave:'] } },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    },
  }, 1700000010000)
  assert.equal(invParsed.continuationType, 'invalidation')
  assert.equal(invParsed.timeoutMs, 10000)
  assert.equal(invParsed.chats.length, 1)
  assert.equal(invParsed.chats[0].message, ':wave:')

  // Already selected Live chat -> null
  const alreadyAll = parseInnerTubeActions({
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
        continuations: [{ timedContinuationData: { continuation: 'NEXT_CONT', timeoutMs: 4200 } }],
        actions: [],
      },
    },
  })
  assert.equal(alreadyAll.allChatContinuation, null)

  // Stub token (<= 60 chars) -> null
  const shortStubAll = parseInnerTubeActions({
    continuationContents: {
      liveChatContinuation: {
        header: {
          liveChatHeaderRenderer: {
            viewSelector: {
              sortFilterSubMenuRenderer: {
                subMenuItems: [
                  { title: 'Top chat', selected: true, continuation: { reloadContinuationData: { continuation: 'SHORT_TOP' } } },
                  { title: 'Live chat', selected: false, continuation: { reloadContinuationData: { continuation: 'SHORT_STUB_44' } } },
                ],
              },
            },
          },
        },
        continuations: [{ timedContinuationData: { continuation: 'NEXT_CONT', timeoutMs: 4200 } }],
        actions: [],
      },
    },
  })
  assert.equal(shortStubAll.allChatContinuation, null)
  assert.equal(parsed.chats.length, 5)
  assert.equal(parsed.deletes.length, 2)

  const msg = parsed.chats[0]
  assert.equal(msg.id, 'it_1')
  assert.equal(msg.authorId, 'UC_MOD_1')
  assert.equal(msg.message, 'Gaspol :ferrari:')
  assert.equal(msg.runs?.length, 2)
  assert.deepEqual(msg.runs[1], {
    type: 'emote',
    id: 'UCcustom/emote1',
    name: ':ferrari:',
    url: 'https://yt3.ggpht.com/ferrari.png',
  })
  assert.equal(msg.badges[0].type, 'mod')
  assert.equal(msg.badges[1].type, 'sub')
  assert.equal(msg.badges[1].iconUrl, 'https://yt3.ggpht.com/member.png')

  assert.equal(parsed.chats[1].kind, 'superchat')
  assert.equal(parsed.chats[1].highlight?.amountText, 'Rp 50.000')
  assert.equal(parsed.chats[1].highlight?.accentColor, '#ffb300')

  assert.equal(parsed.chats[2].kind, 'sticker')
  assert.equal(parsed.chats[2].runs?.[0]?.isSticker, true)

  assert.equal(parsed.chats[3].kind, 'membership')
  assert.equal(parsed.chats[3].highlight?.systemMessage, 'Member for 3 months')
  assert.equal(parsed.chats[3].message, 'Mantap bang!')

  assert.equal(parsed.chats[4].kind, 'gift')
  assert.equal(parsed.chats[4].author, 'GifterYT')

  assert.deepEqual(parsed.deletes, [
    { platform: 'youtube', id: 'it_1' },
    { platform: 'youtube', authorId: 'UC_SPAM' },
  ])
})
