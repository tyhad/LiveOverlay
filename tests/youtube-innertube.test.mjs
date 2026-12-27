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

test('fetchYouTubeLivePageAnonymous enforces credentials:omit, strips cookies, and prefers Live chat over Top chat', async () => {
  let capturedInit = null
  let capturedUrl = ''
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
                          { "title": "Top chat", "continuation": { "reloadContinuationData": { "continuation": "TOP_CHAT_TOKEN" } } },
                          { "title": "Live chat", "continuation": { "reloadContinuationData": { "continuation": "ALL_LIVE_CHAT_TOKEN" } } }
                        ]
                      }
                    }
                  }
                },
                "continuations": [
                  { "reloadContinuationData": { "continuation": "FALLBACK_TOKEN" } }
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
  assert.equal(capturedUrl, 'https://www.youtube.com/%40F1StudioID/live')
  assert.equal(capturedInit.credentials, 'omit')
  assert.equal(capturedInit.cache, 'no-store')
  assert.equal(new Headers(capturedInit.headers).get('cookie'), null)
  assert.equal(new Headers(capturedInit.headers).get('authorization'), null)

  assert.equal(info.apiKey, 'AIzaTestPublicKey')
  assert.equal(info.clientVersion, '2.20261201.00.00')
  assert.equal(info.videoId, 'abcDEF12345')
  assert.equal(info.isLive, true)
  assert.equal(info.viewerCount, 1234)
  assert.equal(info.initialContinuation, 'ALL_LIVE_CHAT_TOKEN')

  const offlineInfo = parseYouTubeLivePageHtml(
    '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"abcDEF12345","isLive":false,"isUpcoming":true}};</script>',
  )
  assert.equal(offlineInfo.isLive, false)
  assert.equal(offlineInfo.isUpcoming, true)
})

test('parseInnerTubeActions parses text, custom emoji runs, badges, super chat, sticker, membership, gift, timeoutMs, and deletes', () => {
  assert.equal(argbIntToHex(0xffe62117), '#e62117')

  const payload = {
    continuationContents: {
      liveChatContinuation: {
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
  assert.equal(parsed.timeoutMs, 4200)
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
