;(function (global) {
  const tags = { tiktok: '[TT]', youtube: '[YT]', twitch: '[TW]' }
  const PODIUM_COLORS = { hit: '#3ddc84', near: '#ffd23f', miss: '#ff6b63' }
  const TOKEN_MARKER = /\uE000(tiktok|youtube|twitch)\uE001|\uE002(hit|near|miss)\uE003([^\uE000-\uE004]*)\uE004/gi
  const MARKUP_TAG = /\[(?:#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})|(\/)|bg=#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})|(\/bg)|([bius])|(\/[bius]))\]/gi
  const stripMarker = (value) => String(value || '').replace(/[\uE000-\uE004]/g, '')
  const SAFE_HEX_COLOR = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/
  const SAFE_URL_RE = /^https?:\/\//i

  /** Placeholder {platformTag} jadi marker privat; renderText() yang mengubahnya jadi
   *  <img> kalau ikon platform tersedia, atau teks tag biasa kalau tidak. */
  function formatChat(event, template, options) {
    const platform = event.platform || ''
    const hideTag = options?.hidePlatformTags === true
    const icon = hideTag ? '' : options?.icons?.[platform]
    const platformTag = hideTag ? '' : (icon ? `\uE000${platform}\uE001` : (options?.tags?.[platform] || tags[platform] || ''))
    const values = {
      platformTag,
      platform, author: stripMarker(event.author), message: stripMarker(event.message),
    }
    return String(template || '{author}: {message}')
      .replace(/\\n/g, '\n')
      .replace(/\{(platformTag|platform|author|message)\}/g, (_, key) => values[key])
      .replace(/^ +/, (lead) => (hideTag ? '' : lead))
  }

  function stripIcons(text, options) {
    const custom = options?.tags || tags
    return String(text ?? '')
      .replace(TOKEN_MARKER, (_, platform, _status, inner) => (
        platform ? (custom[platform.toLowerCase()] || '') : (inner || '')
      ))
      .replace(/[\uE000-\uE004]/g, '')
  }

  function normalizeHexColor(hex) {
    const h = String(hex || '').toLowerCase()
    if (!/^[0-9a-f]{3}([0-9a-f]{3})?$/.test(h)) return ''
    return `#${h}`
  }

  function styleSignature(style) {
    if (!style) return ''
    return [
      style.color || '',
      style.bg ? `${style.bg.id}:${style.bg.color}` : '',
      style.bold ? 'b' : '',
      style.italic ? 'i' : '',
      style.underline ? 'u' : '',
      style.strike ? 's' : '',
    ].join('|')
  }

  /**
   * Parse private platform/podium markers plus balanced inline rich-text markup:
   *   [#RGB] / [#RRGGBB] ... [/]
   *   [bg=#RGB] / [bg=#RRGGBB] ... [/bg]
   *   [b] ... [/b], [i] ... [/i], [u] ... [/u], [s] ... [/s]
   * Unmatched or unknown tags stay literal text. Returns null if no markers or
   * matched markup tags exist (fast path for plain text).
   */
  function parseRichText(text, options) {
    const raw = String(text ?? '')
    const allowMarkup = options?.markup !== false
    const hasMarker = raw.includes('\uE000') || raw.includes('\uE002')
    const hasBracket = allowMarkup && raw.includes('[')
    if (!hasMarker && !hasBracket) return null

    const combined = allowMarkup
      ? new RegExp(`${TOKEN_MARKER.source}|${MARKUP_TAG.source}`, 'gi')
      : new RegExp(TOKEN_MARKER.source, 'gi')

    const tokens = []
    let last = 0
    let match
    let markerCount = 0
    while ((match = combined.exec(raw)) !== null) {
      if (match.index > last) {
        tokens.push({ type: 'text', value: raw.slice(last, match.index) })
      }
      if (match[1]) {
        markerCount++
        tokens.push({ type: 'icon', platform: match[1].toLowerCase() })
      } else if (match[2]) {
        markerCount++
        tokens.push({ type: 'podium', status: match[2].toLowerCase(), value: match[3] || '' })
      } else if (allowMarkup) {
        if (match[4]) {
          tokens.push({ type: 'tag', kind: 'color', op: 'open', color: normalizeHexColor(match[4]), raw: match[0], matched: false })
        } else if (match[5]) {
          tokens.push({ type: 'tag', kind: 'color', op: 'close', raw: match[0], matched: false })
        } else if (match[6]) {
          tokens.push({ type: 'tag', kind: 'bg', op: 'open', color: normalizeHexColor(match[6]), raw: match[0], matched: false })
        } else if (match[7]) {
          tokens.push({ type: 'tag', kind: 'bg', op: 'close', raw: match[0], matched: false })
        } else if (match[8]) {
          tokens.push({ type: 'tag', kind: match[8].toLowerCase(), op: 'open', raw: match[0], matched: false })
        } else if (match[9]) {
          tokens.push({ type: 'tag', kind: match[9].slice(1).toLowerCase(), op: 'close', raw: match[0], matched: false })
        }
      }
      last = combined.lastIndex
    }
    if (last < raw.length) {
      tokens.push({ type: 'text', value: raw.slice(last) })
    }

    // Pass 1: balanced matching per tag kind.
    const stacks = { color: [], bg: [], b: [], i: [], u: [], s: [] }
    let matchedTagCount = 0
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.type !== 'tag') continue
      const stack = stacks[tok.kind]
      if (!stack) continue
      if (tok.op === 'open') {
        stack.push(i)
      } else if (stack.length > 0) {
        const openIdx = stack.pop()
        tokens[openIdx].matched = true
        tok.matched = true
        matchedTagCount += 2
      }
    }

    if (markerCount === 0 && matchedTagCount === 0) return null

    // Pass 2: build flat styled segments, merging adjacent text with identical style.
    const colorStack = []
    const bgStack = []
    const counts = { b: 0, i: 0, u: 0, s: 0 }
    let nextBgId = 1
    const segments = []

    const snapshotStyle = () => {
      const color = colorStack.length > 0 ? colorStack[colorStack.length - 1] : ''
      const bg = bgStack.length > 0 ? bgStack[bgStack.length - 1] : null
      const bold = counts.b > 0
      const italic = counts.i > 0
      const underline = counts.u > 0
      const strike = counts.s > 0
      if (!color && !bg && !bold && !italic && !underline && !strike) return null
      return { color, bg, bold, italic, underline, strike }
    }

    const pushText = (value) => {
      if (!value) return
      const style = snapshotStyle()
      const sig = styleSignature(style)
      const prev = segments[segments.length - 1]
      if (prev && prev.type === 'text' && prev._sig === sig) {
        prev.value += value
        return
      }
      segments.push({ type: 'text', value, style, _sig: sig })
    }

    for (const tok of tokens) {
      if (tok.type === 'text') {
        pushText(tok.value)
      } else if (tok.type === 'tag') {
        if (!tok.matched) {
          pushText(tok.raw)
        } else if (tok.kind === 'color') {
          if (tok.op === 'open') colorStack.push(tok.color)
          else colorStack.pop()
        } else if (tok.kind === 'bg') {
          if (tok.op === 'open') bgStack.push({ color: tok.color, id: nextBgId++ })
          else bgStack.pop()
        } else {
          counts[tok.kind] += tok.op === 'open' ? 1 : -1
        }
      } else if (tok.type === 'icon') {
        segments.push({ type: 'icon', platform: tok.platform, style: snapshotStyle() })
      } else if (tok.type === 'podium') {
        segments.push({ type: 'podium', status: tok.status, value: tok.value, style: snapshotStyle() })
      }
    }

    return segments.map(({ _sig, ...seg }) => seg)
  }

  function stripMarkup(text, options) {
    const raw = String(text ?? '')
    const parsed = parseRichText(raw, { markup: true })
    if (!parsed) return stripIcons(raw, options)
    const custom = options?.tags || tags
    return parsed.map((seg) => {
      if (seg.type === 'icon') return custom[seg.platform] || ''
      return seg.value || ''
    }).join('')
  }

  function resolveBoldWeight(baseFontWeight) {
    const raw = String(baseFontWeight ?? '').trim().toLowerCase()
    const num = raw === 'bold' ? 700 : (raw === 'normal' || !raw ? 400 : Number(raw))
    return Number.isFinite(num) && num >= 700 ? '900' : '700'
  }

  /** Render teks chat / rich markup ke elemen: marker platform jadi <img> inline,
   *  marker akurasi podium (\uE002hit|near|miss\uE003...\uE004) dan tag markup seimbang
   *  ([#hex], [b], [i], [u], [s], [bg=#hex]) jadi <span> aman (textContent, tanpa innerHTML). */
  function renderText(target, text, options) {
    const raw = String(text ?? '')
    const segments = parseRichText(raw, options)
    if (!segments) { target.textContent = raw; return }

    const icon = (platform) => options?.icons?.[platform] || ''
    const tag = (platform) => (options?.tags || tags)[platform] || ''
    const boldWeight = resolveBoldWeight(options?.baseFontWeight)
    const line = document.createElement('span')
    line.style.whiteSpace = options?.whiteSpace === 'nowrap' ? 'nowrap' : 'pre-wrap'
    target.replaceChildren(line)

    let activeBgId = null
    let activeBgEl = null

    for (const seg of segments) {
      const bg = seg.style?.bg || null
      let container = line
      if (bg) {
        if (activeBgId !== bg.id || !activeBgEl) {
          activeBgEl = document.createElement('span')
          activeBgEl.dataset.markupBg = bg.color
          activeBgEl.style.background = bg.color
          activeBgEl.style.padding = '0 0.28em'
          activeBgEl.style.borderRadius = '0.2em'
          activeBgEl.style.boxDecorationBreak = 'clone'
          activeBgEl.style.webkitBoxDecorationBreak = 'clone'
          line.appendChild(activeBgEl)
          activeBgId = bg.id
        }
        container = activeBgEl
      } else {
        activeBgId = null
        activeBgEl = null
      }

      if (seg.type === 'icon') {
        const src = icon(seg.platform)
        if (src) {
          const img = document.createElement('img')
          img.src = src
          img.alt = tag(seg.platform)
          img.draggable = false
          img.style.height = '1em'
          img.style.width = '1em'
          img.style.objectFit = 'contain'
          img.style.verticalAlign = '-0.15em'
          img.style.marginRight = '0.3em'
          img.style.display = 'inline-block'
          container.appendChild(img)
        } else {
          container.appendChild(document.createTextNode(tag(seg.platform)))
        }
      } else if (seg.type === 'podium') {
        const span = document.createElement('span')
        span.dataset.podiumStatus = seg.status
        span.style.color = PODIUM_COLORS[seg.status] || '#ffffff'
        span.style.fontWeight = '700'
        span.textContent = seg.value || ''
        container.appendChild(span)
      } else {
        const st = seg.style
        const hasInlineStyle = st && (st.color || st.bold || st.italic || st.underline || st.strike)
        if (hasInlineStyle) {
          const span = document.createElement('span')
          if (st.color) {
            span.dataset.markupColor = st.color
            span.style.color = st.color
          }
          if (st.bold) {
            span.dataset.markupBold = '1'
            span.style.fontWeight = boldWeight
          }
          if (st.italic) {
            span.dataset.markupItalic = '1'
            span.style.fontStyle = 'italic'
          }
          const dec = []
          if (st.underline) {
            span.dataset.markupUnderline = '1'
            dec.push('underline')
          }
          if (st.strike) {
            span.dataset.markupStrike = '1'
            dec.push('line-through')
          }
          if (dec.length > 0) {
            span.style.textDecoration = dec.join(' ')
          }
          span.textContent = seg.value
          container.appendChild(span)
        } else {
          container.appendChild(document.createTextNode(seg.value))
        }
      }
    }
  }

  const AVATAR_COLORS = ['#fe2c55', '#25f4ee', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6']
  const BADGE_STYLES = {
    owner: { bg: '#fe2c55', color: '#ffffff' },
    mod: { bg: '#3b82f6', color: '#ffffff' },
    vip: { bg: '#a855f7', color: '#ffffff' },
    sub: { bg: '#10b981', color: '#ffffff' },
    gifter: { bg: 'rgba(245, 158, 11, 0.92)', color: '#111827' },
    fan: { bg: 'rgba(236, 72, 153, 0.92)', color: '#ffffff' },
    verified: { bg: '#20d5ec', color: '#0f172a' },
  }

  /** Render teks atau array `runs` (teks + emote/stiker `<img>` aman tanpa innerHTML). */
  function appendMessageContent(doc, targetEl, item, overrideText) {
    const hasRuns = overrideText === undefined && Array.isArray(item?.runs) && item.runs.length > 0
    if (!hasRuns) {
      targetEl.textContent = stripMarker(overrideText !== undefined ? overrideText : (item?.message || ''))
      return
    }
    targetEl.replaceChildren()
    for (const run of item.runs) {
      if (!run || typeof run !== 'object') continue
      if (run.type === 'emote' && typeof run.url === 'string' && SAFE_URL_RE.test(run.url)) {
        const label = stripMarker(run.name || '')
        const img = doc.createElement('img')
        img.className = run.isSticker ? 'tt-chat-sticker' : 'tt-chat-emote'
        img.src = run.url
        img.alt = label
        img.draggable = false
        img.referrerPolicy = 'no-referrer'
        img.style.height = run.isSticker ? '2.6em' : '1.3em'
        img.style.width = run.isSticker ? 'auto' : 'auto'
        img.style.maxWidth = run.isSticker ? '5em' : '3em'
        img.style.objectFit = 'contain'
        img.style.verticalAlign = run.isSticker ? 'middle' : '-0.25em'
        img.style.margin = '0 0.08em'
        img.style.display = 'inline-block'
        img.addEventListener('error', () => {
          img.replaceWith(doc.createTextNode(label))
        })
        targetEl.appendChild(img)
      } else {
        targetEl.appendChild(doc.createTextNode(stripMarker(run.text ?? run.name ?? '')))
      }
    }
  }

  function pickAvatarColor(name) {
    const str = String(name || 'v')
    let hash = 0
    for (let i = 0; i < str.length; i++) hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0
    return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
  }

  const RANK_COLORS = { 1: '#facc15', 2: '#e2e8f0', 3: '#fb923c' }
  const F1_RADIO_STYLE_ID = 'f1-radio-styles'
  const F1_WAVE_HEIGHTS = [0.47, 0.87, 0.67, 1.0, 0.6, 0.33]

  function ensureF1RadioStyles(doc) {
    if (!doc || doc.getElementById(F1_RADIO_STYLE_ID)) return
    const style = doc.createElement('style')
    style.id = F1_RADIO_STYLE_ID
    style.textContent = `
      @keyframes f1RadioWave {
        0%, 100% { transform: scaleY(0.28); }
        50% { transform: scaleY(1); }
      }
      @keyframes f1RadioPulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.35; }
      }
      .f1-radio-slot {
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        padding: 2.625em 2.5em 2.875em 2.5em;
        display: flex;
        align-items: stretch;
        justify-content: center;
        overflow: visible;
        text-shadow: none;
      }
      .f1-radio-card {
        position: relative;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        background: #1D2025;
        border: 0.21875em solid #FFFFFF;
        border-radius: 0.75em;
        transform: rotate(-0.8deg);
        box-shadow: 0 0.875em 1.75em rgba(0, 0, 0, 0.58), 0 0.25em 0.5em rgba(0, 0, 0, 0.62);
        font-family: 'Manrope', system-ui, -apple-system, sans-serif;
        text-shadow: none;
        overflow: visible;
      }
      .f1-radio-lip {
        position: absolute;
        left: -0.0625em;
        right: -0.0625em;
        bottom: -0.0625em;
        height: 0.375em;
        border-radius: 0 0 0.5em 0.5em;
        background: var(--f1-primary, #B8E62E);
        pointer-events: none;
      }
      .f1-radio-tab {
        position: absolute;
        top: -1.1875em;
        left: 1.375em;
        height: 1.875em;
        padding: 0 0.875em 0 0.75em;
        display: inline-flex;
        align-items: center;
        gap: 0.5em;
        background: #262A31;
        border: 0.125em solid #454C59;
        border-radius: 0.375em;
        transform: skewX(-10deg);
        box-sizing: border-box;
      }
      .f1-radio-dot {
        width: 0.5625em;
        height: 0.5625em;
        border-radius: 9999px;
        background: var(--f1-primary, #B8E62E);
        box-shadow: 0 0 0.35em var(--f1-primary, #B8E62E);
        animation: f1RadioPulse 1.4s ease-in-out infinite;
        flex-shrink: 0;
      }
      .f1-radio-label {
        font-family: 'JetBrains Mono', monospace;
        font-weight: 700;
        font-size: 0.71875em;
        letter-spacing: 0.06875em;
        color: #EFF1F4;
        text-transform: uppercase;
        line-height: 1;
        white-space: nowrap;
      }
      .f1-radio-header {
        margin: 1.375em 1.5em 0 1.5em;
        padding-bottom: 0.75em;
        border-bottom: 0.09375em solid #31363F;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75em;
        flex-shrink: 0;
      }
      .f1-radio-author-row {
        display: flex;
        align-items: center;
        gap: 0.625em;
        min-width: 0;
        flex: 1;
      }
      .f1-radio-accent-bar {
        width: 0.25em;
        height: 2em;
        border-radius: 0.125em;
        background: var(--f1-primary, #B8E62E);
        flex-shrink: 0;
      }
      .f1-radio-author {
        font-family: 'Archivo', 'Manrope', system-ui, sans-serif;
        font-weight: 900;
        font-size: 1.375em;
        line-height: 1.1;
        color: #EFF1F4;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 100%;
      }
      .f1-radio-wave {
        display: flex;
        align-items: center;
        gap: 0.25em;
        height: 1.875em;
        flex-shrink: 0;
      }
      .f1-radio-bar {
        width: 0.3125em;
        border-radius: 0.15625em;
        background: var(--f1-primary, #B8E62E);
        transform-origin: center center;
        will-change: transform;
        animation: f1RadioWave 0.95s ease-in-out infinite;
      }
      .f1-radio-msg-wrap {
        padding: 0.75em 1.5em 1.6em 1.5em;
        flex: 1;
        min-height: 0;
        overflow: hidden;
        display: flex;
        align-items: flex-start;
        width: 100%;
        box-sizing: border-box;
      }
      .f1-radio-msg {
        width: 100%;
        font-family: 'Manrope', system-ui, sans-serif;
        font-weight: 800;
        font-size: 1.25em;
        line-height: 1.4;
        color: #EFF1F4;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: normal;
        word-break: break-word;
        overflow-wrap: anywhere;
      }
      .f1-radio-meta {
        position: absolute;
        right: 1.5em;
        bottom: 0.875em;
        font-family: 'JetBrains Mono', monospace;
        font-weight: 700;
        font-size: 0.65625em;
        letter-spacing: 0.0875em;
        color: #9BA3AE;
        text-transform: uppercase;
        line-height: 1;
        white-space: nowrap;
      }
    `
    ;(doc.head || doc.documentElement || doc.body).appendChild(style)
  }

  function resolveThemeForItem(item, options) {
    const resolver = options?.themeResolver || global.F1RadioTheme?.resolveF1RadioTheme
    if (typeof resolver === 'function') {
      return resolver(item?.author || '', item?.message || '', {
        f1Logos: options?.f1Logos,
        f1Drivers: options?.f1Drivers,
        customKeywords: options?.f1RadioKeywords,
      })
    }
    return {
      teamId: 'f1',
      teamName: 'Formula 1',
      teamAbbr: 'F1',
      matched: false,
      matchedBy: 'none',
      matchedKeyword: '',
      driver: null,
      colors: {
        primary: '#E10600',
        text: '#F8FAFC',
        bandBg: 'rgba(225, 6, 0, 0.16)',
        border: 'rgba(225, 6, 0, 0.65)',
        glow: 'rgba(225, 6, 0, 0.28)',
      },
      logoUrl: options?.f1Logos?.f1 || '/f1-logos/f1.svg',
    }
  }

  /**
   * Render kartu Chat Notification bergaya Tyhad 2027 CHAT RADIO:
   * - Desain sesuai obj-team-radio-card.svg (560x260 proporsional, tilt -0.8deg, tab skewed).
   * - 0% logo/tag platform dan 0% avatar.
   * - Aksen default Acid Lime (#B8E62E), otomatis mengikuti warna tim F1 bila cocok atau !command dipakai.
   */
  function renderF1RadioCard(target, item, options) {
    const doc = target.ownerDocument || document
    ensureF1RadioStyles(doc)

    const theme = resolveThemeForItem(item, options)
    const boxWidth = Number(options?.boxWidth) || 0
    const boxHeight = Number(options?.boxHeight) || 0
    const scale = (boxWidth > 0 && boxHeight > 0)
      ? Math.min(boxWidth / 560, boxHeight / 260)
      : (boxHeight > 0 ? boxHeight / 260 : 1)
    const baseFontPx = Math.max(8, 16 * scale)
    const driverNumber = theme.driver?.number || ''
    const accentColor = theme.matched ? theme.colors.primary : '#B8E62E'
    const metaText = (theme.matched && driverNumber)
      ? `${theme.teamAbbr} // #${driverNumber}`
      : (theme.matched ? `${theme.teamAbbr} // RADIO` : 'LIVE CHAT')
    const senderText = stripMarker(item?.author || 'viewer')
    const resolvedMsg = typeof theme.displayMessage === 'string'
      ? stripMarker(theme.displayMessage).trim()
      : stripMarker(item?.message || '').trim()

    const sig = [
      senderText,
      resolvedMsg,
      theme.teamId,
      theme.matched ? 1 : 0,
      driverNumber,
      accentColor,
      metaText,
      Math.round(baseFontPx * 10),
    ].join('|')

    const existing = target.firstElementChild
    if (existing && existing.classList?.contains('f1-radio-slot') && existing.dataset?.f1RadioSig === sig) {
      return theme
    }

    const slot = doc.createElement('div')
    slot.className = 'f1-radio-slot'
    slot.dataset.f1RadioSig = sig
    slot.style.fontSize = `${baseFontPx}px`
    slot.style.setProperty('--f1-primary', accentColor)

    const card = doc.createElement('div')
    card.className = `f1-radio-card f1-radio-card--${theme.teamId}`
    card.dataset.f1Team = theme.teamId
    if (driverNumber) card.dataset.f1DriverNumber = driverNumber
    card.style.setProperty('--f1-primary', accentColor)

    // Bottom accent lip
    const lip = doc.createElement('div')
    lip.className = 'f1-radio-lip'
    lip.setAttribute('aria-hidden', 'true')
    card.appendChild(lip)

    // Top-left skewed tab
    const tab = doc.createElement('div')
    tab.className = 'f1-radio-tab'
    const dot = doc.createElement('span')
    dot.className = 'f1-radio-dot'
    tab.appendChild(dot)
    const radioLabel = doc.createElement('span')
    radioLabel.className = 'f1-radio-label'
    radioLabel.textContent = 'CHAT RADIO'
    tab.appendChild(radioLabel)
    card.appendChild(tab)

    // Header: left accent bar + sender, right 6-bar waveform
    const header = doc.createElement('div')
    header.className = 'f1-radio-header'

    const authorRow = doc.createElement('div')
    authorRow.className = 'f1-radio-author-row'
    const accentBar = doc.createElement('span')
    accentBar.className = 'f1-radio-accent-bar'
    accentBar.setAttribute('aria-hidden', 'true')
    authorRow.appendChild(accentBar)
    const authorEl = doc.createElement('span')
    authorEl.className = 'f1-radio-author'
    authorEl.textContent = senderText
    authorRow.appendChild(authorEl)
    header.appendChild(authorRow)

    const wave = doc.createElement('div')
    wave.className = 'f1-radio-wave'
    wave.setAttribute('aria-hidden', 'true')
    for (let i = 0; i < F1_WAVE_HEIGHTS.length; i++) {
      const bar = doc.createElement('span')
      bar.className = 'f1-radio-bar'
      bar.style.height = `${Math.round(F1_WAVE_HEIGHTS[i] * 100)}%`
      bar.style.animationDelay = `${((i * 0.11) % 0.9).toFixed(2)}s`
      bar.style.animationDuration = `${(0.75 + (i % 3) * 0.14).toFixed(2)}s`
      wave.appendChild(bar)
    }
    header.appendChild(wave)
    card.appendChild(header)

    // Message body (2-line clamp)
    const msgWrap = doc.createElement('div')
    msgWrap.className = 'f1-radio-msg-wrap'
    const msgEl = doc.createElement('div')
    msgEl.className = 'f1-radio-msg'
    const usedCommand = theme.matchedBy === 'command'
    if (!usedCommand && Array.isArray(item?.runs) && item.runs.length > 0) {
      appendMessageContent(doc, msgEl, item)
    } else {
      msgEl.textContent = resolvedMsg
    }
    msgEl.style.webkitLineClamp = '2'
    msgEl.style.lineClamp = '2'
    msgWrap.appendChild(msgEl)
    card.appendChild(msgWrap)

    // Bottom-right meta label
    const metaEl = doc.createElement('div')
    metaEl.className = 'f1-radio-meta'
    metaEl.textContent = metaText
    card.appendChild(metaEl)

    slot.appendChild(card)
    target.replaceChildren(slot)

    return theme
  }

  const YT_GAMING_STYLE_ID = 'yt-gaming-styles'
  const SVG_NS = 'http://www.w3.org/2000/svg'

  function ensureYtGamingStyles(doc) {
    if (!doc || doc.getElementById(YT_GAMING_STYLE_ID)) return
    const style = doc.createElement('style')
    style.id = YT_GAMING_STYLE_ID
    style.textContent = `
      @keyframes tyPitwallPop {
        0% {
          opacity: 0;
          transform: translateY(0.7em) scale(0.94) rotate(-2.5deg);
        }
        100% {
          opacity: 1;
          transform: translateY(0) scale(1) rotate(-1.2deg);
        }
      }
      .ty-chat-slot {
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        justify-content: center;
        padding: 1.2em 0.9em 1.65em;
        font-family: 'Manrope', system-ui, -apple-system, sans-serif;
        text-shadow: none;
      }
      .ty-chat-bubble-wrap {
        position: relative;
        isolation: isolate;
        display: flex;
        flex-direction: column;
        width: 100%;
        max-height: 100%;
        transform: rotate(-1.2deg);
        transform-origin: 20% 80%;
        filter: drop-shadow(0 0.5em 1em rgba(0, 0, 0, 0.48));
        animation: tyPitwallPop 320ms cubic-bezier(0.22, 1, 0.36, 1) both;
      }
      .ty-chat-bubble-wrap--static {
        animation: none;
      }
      .ty-chat-header {
        position: relative;
        display: flex;
        align-items: center;
        gap: 0.4em;
        margin: 0 0 -0.7em 1em;
        max-width: calc(100% - 2em);
        flex-shrink: 0;
      }
      .ty-chat-pill-slot {
        position: relative;
        display: inline-flex;
        min-width: 0;
      }
      .ty-chat-pill-slot--author {
        max-width: calc(100% - 4.8em);
      }
      .ty-chat-pill-halo {
        position: absolute;
        inset: -0.3em;
        background: #FFFFFF;
        pointer-events: none;
        z-index: 1;
      }
      .ty-chat-pill-halo--author {
        border-radius: 0.78em;
      }
      .ty-chat-pill-halo--platform {
        border-radius: 0.62em;
      }
      .ty-chat-author {
        position: relative;
        z-index: 3;
        display: inline-flex;
        align-items: center;
        padding: 0.3em 0.7em;
        border-radius: 0.5em;
        background: #B83B1D;
        color: #FFFFFF;
        border: 0.2em solid #16222C;
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.75em;
        font-weight: 700;
        letter-spacing: 0.04em;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 100%;
      }
      .ty-chat-bubble-wrap[data-role="member"] .ty-chat-author {
        background: #F2C230;
        color: #16222C;
      }
      .ty-chat-bubble-wrap[data-role="mod"] .ty-chat-author,
      .ty-chat-bubble-wrap[data-role="host"] .ty-chat-author {
        background: #16222C;
        color: #F2C230;
      }
      .ty-chat-platform {
        position: relative;
        z-index: 3;
        display: inline-flex;
        align-items: center;
        padding: 0.2em 0.5em;
        border-radius: 0.35em;
        background: #16222C;
        color: #F2C230;
        border: 0.15em solid #16222C;
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.55em;
        font-weight: 700;
        letter-spacing: 0.1em;
        line-height: 1.2;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .ty-chat-body {
        position: relative;
        z-index: 2;
        min-height: 0;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        background-color: #ECE7DD;
        color: #16222C;
        border: 0.225em solid #16222C;
        border-radius: 1.1em;
        box-shadow: 0 0 0 0.4em #FFFFFF;
        padding: 1.3em 1.2em 0.9em;
      }
      .ty-chat-body::after {
        content: '';
        position: absolute;
        right: 0;
        bottom: 0;
        width: 8em;
        height: 4.4em;
        pointer-events: none;
        z-index: 0;
        background-image: radial-gradient(rgba(226, 85, 50, 0.16) 1.5px, transparent 1.5px);
        background-size: 0.5em 0.5em;
        background-position: right bottom;
      }
      .ty-chat-message {
        position: relative;
        z-index: 1;
        margin: 0;
        font-family: 'Manrope', system-ui, sans-serif;
        font-size: 1em;
        font-weight: 700;
        line-height: 1.38;
        color: #16222C;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: normal;
        word-break: break-word;
        overflow-wrap: anywhere;
      }
      .ty-chat-meta {
        position: relative;
        z-index: 1;
        margin-top: 0.5em;
        flex-shrink: 0;
        text-align: right;
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.55em;
        font-weight: 700;
        letter-spacing: 0.1em;
        color: #506372;
        line-height: 1.2;
      }
      .ty-chat-tail-wrap {
        position: relative;
        flex-shrink: 0;
        width: 3.6em;
        height: 1.8em;
        margin: -0.25em 0 0 2.2em;
        pointer-events: none;
      }
      .ty-chat-tail-bg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        z-index: 1;
        overflow: visible;
      }
      .ty-chat-tail-fg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        z-index: 4;
        overflow: visible;
      }
    `
    ;(doc.head || doc.documentElement || doc.body).appendChild(style)
  }

  function resolveYtGamingRole(item, options) {
    const badges = Array.isArray(item?.badges) ? item.badges : []
    if (badges.some((b) => b?.type === 'owner')) return { role: 'host', badge: 'HOST' }
    if (badges.some((b) => b?.type === 'mod')) return { role: 'mod', badge: 'MOD' }
    if (badges.some((b) => b?.type === 'vip')) return { role: 'member', badge: 'VIP' }
    if (badges.some((b) => b?.type === 'sub')) return { role: 'member', badge: 'MEMBER' }
    if (options?.hidePlatformTags) return { role: 'viewer', badge: 'CHAT' }
    const p = item?.platform
    return { role: 'viewer', badge: p === 'tiktok' ? 'TT' : (p === 'twitch' ? 'TW' : 'YT') }
  }

  function createSvgPath(doc, attrs) {
    const path = doc.createElementNS(SVG_NS, 'path')
    for (const [k, v] of Object.entries(attrs)) {
      path.setAttribute(k, String(v))
    }
    return path
  }

  function createTailSvg(doc, className, paths) {
    const svg = doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', className)
    svg.setAttribute('viewBox', '0 0 72 36')
    svg.setAttribute('width', '72')
    svg.setAttribute('height', '36')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('aria-hidden', 'true')
    for (const p of paths) svg.appendChild(createSvgPath(doc, p))
    return svg
  }

  /**
   * Render kartu Chat Notification bergaya Tyhad YouTube Gaming (comic sticker die-cut).
   */
  function renderYtGamingCard(target, item, options) {
    const doc = target.ownerDocument || document
    ensureYtGamingStyles(doc)

    const { role, badge } = resolveYtGamingRole(item, options)
    const platform = item?.platform || ''
    const author = stripMarker(item?.author || 'viewer')
    const message = stripMarker(item?.message || '').trim()
    const animate = options?.animate !== false
    const runsSig = Array.isArray(item?.runs) ? item.runs.map((r) => `${r.type}:${r.name || r.text || ''}:${r.url || ''}`).join(',') : ''
    const hlSig = item?.highlight ? `${item.highlight.label}:${item.highlight.amountText || ''}` : ''

    const rawFontSize = Math.max(10, Number(options?.fontSize) || 20)
    const boxWidth = Number(options?.boxWidth) || 0
    const boxHeight = Number(options?.boxHeight) || 0
    const padding = Math.max(0, Number(options?.padding) || 0)
    const innerHeight = boxHeight > 0 ? Math.max(80, boxHeight - padding * 2) : 0
    const innerWidth = boxWidth > 0 ? Math.max(160, boxWidth - padding * 2) : 0
    const heightCap = innerHeight > 0 ? Math.max(10, innerHeight / 10.6) : rawFontSize
    const widthCap = innerWidth > 0 ? Math.max(10, innerWidth / 19) : rawFontSize
    const cardFontSize = Math.min(rawFontSize, heightCap, widthCap)
    const msgAlign = options?.textAlign === 'center' ? 'center' : (options?.textAlign === 'right' ? 'right' : 'left')

    const sig = [
      author,
      message,
      platform,
      role,
      badge,
      msgAlign,
      runsSig,
      hlSig,
      Math.round(cardFontSize * 10),
      Math.round(innerWidth),
      Math.round(innerHeight),
      animate ? 1 : 0,
    ].join('|')

    const existing = target.firstElementChild
    if (existing && existing.classList?.contains('ty-chat-slot') && existing.dataset?.tyGamingSig === sig) {
      return { role, badge }
    }

    const slot = doc.createElement('div')
    slot.className = 'ty-chat-slot'
    slot.dataset.tyGamingSig = sig
    slot.style.fontSize = `${cardFontSize}px`

    const wrap = doc.createElement('div')
    wrap.className = animate ? 'ty-chat-bubble-wrap' : 'ty-chat-bubble-wrap ty-chat-bubble-wrap--static'
    wrap.dataset.role = role

    // 1. Header tabs (author + role/platform badge) with seamless #FFFFFF die-cut halo behind body
    const header = doc.createElement('div')
    header.className = 'ty-chat-header'

    const authorSlot = doc.createElement('div')
    authorSlot.className = 'ty-chat-pill-slot ty-chat-pill-slot--author'
    const authorHalo = doc.createElement('span')
    authorHalo.className = 'ty-chat-pill-halo ty-chat-pill-halo--author'
    authorHalo.setAttribute('aria-hidden', 'true')
    const authorEl = doc.createElement('span')
    authorEl.className = 'ty-chat-author'
    authorEl.textContent = author
    authorSlot.appendChild(authorHalo)
    authorSlot.appendChild(authorEl)
    header.appendChild(authorSlot)

    const badgeSlot = doc.createElement('div')
    badgeSlot.className = 'ty-chat-pill-slot'
    const badgeHalo = doc.createElement('span')
    badgeHalo.className = 'ty-chat-pill-halo ty-chat-pill-halo--platform'
    badgeHalo.setAttribute('aria-hidden', 'true')
    const badgeEl = doc.createElement('span')
    badgeEl.className = 'ty-chat-platform'
    badgeEl.textContent = badge
    badgeSlot.appendChild(badgeHalo)
    badgeSlot.appendChild(badgeEl)
    header.appendChild(badgeSlot)

    wrap.appendChild(header)

    // 2. Bubble body + message + meta
    const body = doc.createElement('div')
    body.className = 'ty-chat-body'

    const msgEl = doc.createElement('p')
    msgEl.className = 'ty-chat-message'
    msgEl.style.textAlign = msgAlign
    appendMessageContent(doc, msgEl, item)

    const chromeHeightPx = cardFontSize * 8.95 + 4
    const lineHeightPx = cardFontSize * 1.38
    const estimatedLines = innerHeight > 0
      ? Math.max(1, Math.floor((innerHeight - chromeHeightPx) / lineHeightPx))
      : 3
    msgEl.style.webkitLineClamp = String(estimatedLines)
    msgEl.style.lineClamp = String(estimatedLines)

    const metaEl = doc.createElement('div')
    metaEl.className = 'ty-chat-meta'
    metaEl.textContent = item?.highlight?.label
      ? [item.highlight.label, item.highlight.amountText].filter(Boolean).join(' · ')
      : 'LIVE CHAT · JUST NOW'

    body.appendChild(msgEl)
    body.appendChild(metaEl)
    wrap.appendChild(body)

    // 3. Comic speech tail (white backing at z-1, cream fill + ink stroke at z-4)
    const tailWrap = doc.createElement('div')
    tailWrap.className = 'ty-chat-tail-wrap'
    tailWrap.appendChild(createTailSvg(doc, 'ty-chat-tail-bg', [
      { d: 'M 18 0 L 4 32 L 58 0 Z', fill: '#FFFFFF', stroke: '#FFFFFF', 'stroke-width': '16', 'stroke-linejoin': 'round' },
    ]))
    tailWrap.appendChild(createTailSvg(doc, 'ty-chat-tail-fg', [
      { d: 'M 22 -1 L 8 28 L 54 -1 Z', fill: '#ECE7DD' },
      { d: 'M 22 0 L 8 28 L 54 0', stroke: '#16222C', 'stroke-width': '4.5', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' },
    ]))
    wrap.appendChild(tailWrap)

    slot.appendChild(wrap)
    target.replaceChildren(slot)

    // Refine line-clamp once after layout if the bubble overflows the slot height.
    if (innerHeight > 0 && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const overflow = wrap.scrollHeight - slot.clientHeight
        if (overflow > 2) {
          const computedLh = parseFloat(global.getComputedStyle?.(msgEl)?.lineHeight || '') || lineHeightPx
          const curLines = Number(msgEl.style.webkitLineClamp) || estimatedLines
          const reduced = Math.max(1, curLines - Math.ceil(overflow / computedLh))
          msgEl.style.webkitLineClamp = String(reduced)
          msgEl.style.lineClamp = String(reduced)
        }
      })
    }

    return { role, badge }
  }

  /** Render daftar pesan/viewer/follower bergaya TikTok Live (avatar bulat kiri, nama+ikon/badge atas, pesan/subtext bawah),
   *  atau F1 Team Radio khusus untuk mode `notif` dengan `displayStyle: 'f1Radio'`. */
  function renderChatList(target, items, options) {
    const rawMode = options?.mode || 'stack'
    const mode = rawMode === 'notif' ? 'single' : rawMode

    if (mode === 'single' && options?.displayStyle === 'f1Radio') {
      const first = Array.isArray(items) && items.length > 0 ? items[0] : null
      if (first) {
        renderF1RadioCard(target, first, options)
        return
      }
      target.replaceChildren()
      return
    }

    if (mode === 'single' && options?.displayStyle === 'ytGaming') {
      const first = Array.isArray(items) && items.length > 0 ? items[0] : null
      if (first) {
        renderYtGamingCard(target, first, options)
        return
      }
      target.replaceChildren()
      return
    }

    const list = document.createElement('div')
    list.className = `tt-chat-list tt-chat-list--${mode}`
    list.style.width = '100%'
    list.style.display = 'flex'
    list.style.flexDirection = 'column'
    list.style.gap = '0.5em'

    const icon = (platform) => options?.icons?.[platform] || ''
    const tag = (platform) => (options?.tags || tags)[platform] || ''
    const alignRight = options?.textAlign === 'right'

    for (const item of items || []) {
      const row = document.createElement('div')
      row.className = 'tt-chat-item'
      row.style.display = 'flex'
      row.style.alignItems = mode === 'topViewers' ? 'center' : 'flex-start'
      row.style.gap = '0.55em'
      row.style.width = '100%'
      row.style.minWidth = '0'
      if (alignRight) row.style.flexDirection = 'row-reverse'

      if (mode === 'topViewers') {
        const rank = Number(item.rank) || 1
        const rankEl = document.createElement('span')
        rankEl.className = 'tt-chat-rank'
        rankEl.textContent = `#${rank}`
        rankEl.style.fontSize = '0.85em'
        rankEl.style.fontWeight = '800'
        rankEl.style.minWidth = '1.9em'
        rankEl.style.textAlign = 'center'
        rankEl.style.flexShrink = '0'
        rankEl.style.color = RANK_COLORS[rank] || 'rgba(255, 255, 255, 0.65)'
        row.appendChild(rankEl)
      }

      const avatarWrap = document.createElement('div')
      avatarWrap.className = 'tt-chat-avatar'
      avatarWrap.style.width = '2.15em'
      avatarWrap.style.height = '2.15em'
      avatarWrap.style.flexShrink = '0'
      avatarWrap.style.borderRadius = '9999px'
      avatarWrap.style.overflow = 'hidden'
      avatarWrap.style.display = 'flex'
      avatarWrap.style.alignItems = 'center'
      avatarWrap.style.justifyContent = 'center'
      avatarWrap.style.marginTop = '0.1em'
      avatarWrap.style.background = pickAvatarColor(item.author)
      avatarWrap.style.color = '#ffffff'
      avatarWrap.style.fontWeight = '800'
      avatarWrap.style.fontSize = '1em'

      const fallbackSpan = document.createElement('span')
      fallbackSpan.className = 'tt-chat-avatar-fallback'
      fallbackSpan.textContent = (String(item.author || '?').trim()[0] || '?').toUpperCase()
      fallbackSpan.style.fontSize = '0.85em'
      fallbackSpan.style.lineHeight = '1'
      avatarWrap.appendChild(fallbackSpan)

      if (item.avatar) {
        const avatarImg = document.createElement('img')
        avatarImg.src = item.avatar
        avatarImg.alt = ''
        avatarImg.draggable = false
        avatarImg.referrerPolicy = 'no-referrer'
        avatarImg.style.width = '100%'
        avatarImg.style.height = '100%'
        avatarImg.style.objectFit = 'cover'
        avatarImg.style.display = 'block'
        fallbackSpan.style.display = 'none'
        avatarImg.addEventListener('error', () => {
          avatarImg.remove()
          fallbackSpan.style.display = ''
        })
        avatarWrap.appendChild(avatarImg)
      }

      const body = document.createElement('div')
      body.className = 'tt-chat-body'
      body.style.display = 'flex'
      body.style.flexDirection = 'column'
      body.style.minWidth = '0'
      body.style.flex = '1'
      body.style.gap = '0.12em'
      if (alignRight) body.style.alignItems = 'flex-end'

      const meta = document.createElement('div')
      meta.className = 'tt-chat-meta'
      meta.style.display = 'flex'
      meta.style.alignItems = 'center'
      meta.style.flexWrap = 'wrap'
      meta.style.gap = '0.32em'
      meta.style.lineHeight = '1.2'
      if (alignRight) meta.style.justifyContent = 'flex-end'

      const platform = item.platform || ''
      const hidePlatformTags = options?.hidePlatformTags === true
      if (!hidePlatformTags) {
        const iconSrc = icon(platform)
        if (iconSrc) {
          const pImg = document.createElement('img')
          pImg.className = 'tt-chat-platform-icon'
          pImg.src = iconSrc
          pImg.alt = tag(platform)
          pImg.draggable = false
          pImg.style.height = '0.9em'
          pImg.style.width = '0.9em'
          pImg.style.objectFit = 'contain'
          pImg.style.flexShrink = '0'
          meta.appendChild(pImg)
        } else if (tag(platform)) {
          const pTag = document.createElement('span')
          pTag.className = 'tt-chat-platform-tag'
          pTag.textContent = tag(platform)
          pTag.style.fontSize = '0.72em'
          pTag.style.fontWeight = '700'
          pTag.style.opacity = '0.8'
          meta.appendChild(pTag)
        }
      }

      const badges = Array.isArray(item.badges) ? item.badges.slice(0, 4) : []
      for (const b of badges) {
        if (!b || !b.label) continue
        const style = BADGE_STYLES[b.type] || { bg: 'rgba(255,255,255,0.2)', color: '#ffffff' }
        const badgeEl = document.createElement('span')
        badgeEl.className = `tt-chat-badge tt-chat-badge--${b.type || 'default'}`
        if (b.iconUrl && SAFE_URL_RE.test(b.iconUrl)) {
          const bImg = document.createElement('img')
          bImg.src = b.iconUrl
          bImg.alt = String(b.label)
          bImg.draggable = false
          bImg.referrerPolicy = 'no-referrer'
          bImg.style.height = '0.95em'
          bImg.style.width = '0.95em'
          bImg.style.objectFit = 'contain'
          bImg.style.display = 'block'
          badgeEl.style.padding = '0.05em'
          badgeEl.style.background = 'transparent'
          badgeEl.addEventListener('error', () => {
            badgeEl.textContent = String(b.label)
            badgeEl.style.padding = '0.12em 0.42em'
            badgeEl.style.background = style.bg
            badgeEl.style.color = style.color
          })
          badgeEl.appendChild(bImg)
        } else {
          badgeEl.textContent = String(b.label)
          badgeEl.style.padding = '0.12em 0.42em'
          badgeEl.style.background = style.bg
          badgeEl.style.color = style.color
        }
        badgeEl.style.fontSize = '0.62em'
        badgeEl.style.fontWeight = '800'
        badgeEl.style.borderRadius = '9999px'
        badgeEl.style.lineHeight = '1.15'
        badgeEl.style.letterSpacing = '0.02em'
        badgeEl.style.flexShrink = '0'
        meta.appendChild(badgeEl)
      }

      if (item.highlight && item.highlight.label) {
        const hl = item.highlight
        const hlEl = document.createElement('span')
        hlEl.className = 'tt-chat-highlight'
        hlEl.textContent = [hl.label, hl.amountText].filter(Boolean).join(' · ')
        hlEl.style.fontSize = '0.62em'
        hlEl.style.fontWeight = '800'
        hlEl.style.padding = '0.12em 0.48em'
        hlEl.style.borderRadius = '9999px'
        hlEl.style.lineHeight = '1.15'
        hlEl.style.letterSpacing = '0.03em'
        hlEl.style.background = (typeof hl.accentColor === 'string' && SAFE_HEX_COLOR.test(hl.accentColor)) ? hl.accentColor : '#f59e0b'
        hlEl.style.color = '#ffffff'
        hlEl.style.flexShrink = '0'
        meta.appendChild(hlEl)
      }

      const authorEl = document.createElement('span')
      authorEl.className = 'tt-chat-author'
      authorEl.textContent = stripMarker(item.author || 'viewer')
      authorEl.style.fontSize = '0.82em'
      authorEl.style.fontWeight = '700'
      authorEl.style.color = (typeof item.authorColor === 'string' && SAFE_HEX_COLOR.test(item.authorColor))
        ? item.authorColor
        : 'rgba(255, 255, 255, 0.72)'
      authorEl.style.whiteSpace = 'nowrap'
      authorEl.style.overflow = 'hidden'
      authorEl.style.textOverflow = 'ellipsis'
      authorEl.style.maxWidth = '100%'
      meta.appendChild(authorEl)

      const msgEl = document.createElement('div')
      msgEl.className = 'tt-chat-msg'
      if (mode === 'topViewers') {
        msgEl.textContent = `${Number(item.score || 0).toLocaleString()} pts`
        msgEl.style.fontSize = '0.82em'
        msgEl.style.opacity = '0.85'
      } else if (mode === 'followers') {
        msgEl.textContent = 'Followed'
        msgEl.style.fontSize = '0.85em'
        msgEl.style.fontWeight = '600'
        msgEl.style.color = '#34d399'
      } else {
        appendMessageContent(document, msgEl, item)
        msgEl.style.fontSize = '1em'
      }
      msgEl.style.lineHeight = '1.3'
      msgEl.style.whiteSpace = 'pre-wrap'
      msgEl.style.wordBreak = 'break-word'

      body.appendChild(meta)
      if (mode === 'single' || mode === 'stack') {
        const sysMsg = item.highlight?.systemMessage
        if (sysMsg && sysMsg !== item.message) {
          const sysEl = document.createElement('div')
          sysEl.className = 'tt-chat-system-msg'
          sysEl.textContent = stripMarker(sysMsg)
          sysEl.style.fontSize = '0.78em'
          sysEl.style.opacity = '0.8'
          sysEl.style.fontStyle = 'italic'
          body.appendChild(sysEl)
        }
      }
      body.appendChild(msgEl)
      row.appendChild(avatarWrap)
      row.appendChild(body)
      list.appendChild(row)
    }

    target.replaceChildren(list)
  }

  global.ChatFormat = { formatChat, tags, stripIcons, parseRichText, stripMarkup, renderText, renderChatList, renderF1RadioCard, renderYtGamingCard, appendMessageContent }
})(window)
