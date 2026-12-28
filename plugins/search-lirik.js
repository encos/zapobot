const USER_AGENT = 'Musixmatch/2025120901 CFNetwork/3860.300.31 Darwin/25.2.0'
const APP_ID = 'mac-ios-v2.0'
const BASE_URL = 'https://apic-appmobile.musixmatch.com/ws/1.1/'

let cachedToken = null
let tokenExpiresAt = 0

const BASE_HEADERS = {
  'X-Cookie': 'x-mxm-token-guid=',
  'x-mxm-app-version': '10.1.1',
  'X-User-Agent': USER_AGENT,
  'Accept-Language': 'en-US,en;q=0.9',
  Accept: 'application/json'
}

async function setReact(m, conn, emoji) {
  if (!emoji) return
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
    return
  }
  const targetKey = m?.raw?.key || m?.key
  if (conn && typeof conn.sendMessage === 'function' && targetKey) {
    await conn.sendMessage(m.chat, { react: { text: emoji, key: targetKey } }).catch(() => {})
  }
}

async function sendMediaOrText(m, conn, payload, fallbackText) {
  const quote = m?.raw || m?.msg || m
  if (payload?.image && typeof m?.Image === 'function' && !payload.caption) {
    return m.Image(payload.image)
  }
  if (conn && typeof conn.sendMessage === 'function') {
    return conn.sendMessage(m.chat, payload, { quoted: quote })
  }
  return m.reply(fallbackText)
}

function formatDuration(seconds) {
  if (!seconds || typeof seconds !== 'number') return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

async function getUserToken(forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken
  }

  const url = `${BASE_URL}token.get?format=json&app_id=${APP_ID}&t=${Date.now()}`
  const res = await fetch(url, {
    headers: BASE_HEADERS,
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) {
    throw new Error(`Failed to request Musixmatch token (${res.status})`)
  }

  const data = await res.json()
  const token = data?.message?.body?.user_token

  if (
    !token ||
    token.startsWith('UpgradeOnly') ||
    token === '00000000000000000000000000000000000000000000000000000000'
  ) {
    throw new Error('Musixmatch returned invalid or restricted token')
  }

  cachedToken = token
  tokenExpiresAt = Date.now() + 6 * 60 * 60 * 1000
  return cachedToken
}

async function requestApi(endpoint, params = {}) {
  let token = await getUserToken()
  const query = new URLSearchParams({
    format: 'json',
    app_id: APP_ID,
    usertoken: token,
    ...params
  })

  let res = await fetch(`${BASE_URL}${endpoint}?${query.toString()}`, {
    headers: BASE_HEADERS,
    signal: AbortSignal.timeout(25000)
  })
  if (!res.ok) {
    throw new Error(`Musixmatch API HTTP ${res.status} on ${endpoint}`)
  }
  let json = await res.json()

  if (json?.message?.header?.status_code === 401 && json?.message?.header?.hint === 'renew') {
    token = await getUserToken(true)
    query.set('usertoken', token)
    res = await fetch(`${BASE_URL}${endpoint}?${query.toString()}`, {
      headers: BASE_HEADERS,
      signal: AbortSignal.timeout(25000)
    })
    if (!res.ok) {
      throw new Error(`Musixmatch API HTTP ${res.status} on ${endpoint} retry`)
    }
    json = await res.json()
  }

  return json.message
}

async function searchTracks(query, options = {}) {
  if (!query || typeof query !== 'string') {
    throw new Error('Search query is required')
  }

  const limit = options.limit || 10
  const page = options.page || 1

  const params = {
    page_size: limit,
    page,
    s_track_rating: 'desc',
    f_has_lyrics: options.hasLyricsOnly === false ? 0 : 1
  }

  if (options.title && options.artist) {
    params.q_track = options.title
    params.q_artist = options.artist
  } else {
    params.q_track_artist = query
  }

  const msg = await requestApi('track.search', params)
  const tracksRaw = msg?.body?.track_list || []

  return tracksRaw.map((item) => {
    const t = item.track || {}
    const cover =
      t.album_coverart_800x800 ||
      t.album_coverart_500x500 ||
      t.album_coverart_350x350 ||
      t.album_coverart_100x100 ||
      null

    return {
      id: t.track_id,
      title: t.track_name || 'Unknown Title',
      artist: t.artist_name || 'Unknown Artist',
      artist_id: t.artist_id,
      album: t.album_name,
      album_id: t.album_id,
      duration: t.track_length,
      duration_formatted: formatDuration(t.track_length),
      cover,
      has_lyrics: Boolean(t.has_lyrics),
      has_subtitles: Boolean(t.has_subtitles),
      has_richsync: Boolean(t.has_richsync),
      rating: t.track_rating,
      spotify_id: t.track_spotify_id || null,
      share_url: t.track_share_url || null
    }
  })
}

async function getLyrics(trackId, options = {}) {
  if (!trackId) {
    throw new Error('track_id is required')
  }

  const [lyricsMsg, subtitleMsg] = await Promise.all([
    requestApi('track.lyrics.get', { track_id: trackId }),
    options.synced !== false
      ? requestApi('track.subtitle.get', { track_id: trackId, subtitle_format: 'lrc' }).catch(() => null)
      : Promise.resolve(null)
  ])

  const lyricsObj = lyricsMsg?.body?.lyrics
  const subtitleObj = subtitleMsg?.body?.subtitle

  if (!lyricsObj && !subtitleObj) {
    throw new Error('Lyrics not found for this track')
  }

  return {
    track_id: Number(trackId),
    lyrics: lyricsObj?.lyrics_body ? lyricsObj.lyrics_body.trim() : null,
    synced_lyrics: subtitleObj?.subtitle_body ? subtitleObj.subtitle_body.trim() : null,
    language: lyricsObj?.lyrics_language || subtitleObj?.subtitle_language || null,
    explicit: Boolean(lyricsObj?.explicit),
    copyright: lyricsObj?.lyrics_copyright || null
  }
}

async function searchLyrics(query, options = {}) {
  const tracks = await searchTracks(query, { ...options, limit: 1 })
  if (tracks.length === 0) {
    throw new Error(`Lagu tidak ditemukan untuk pencarian: "${query}"`)
  }

  const topTrack = tracks[0]
  const lyricsData = await getLyrics(topTrack.id, options)

  return {
    track: topTrack,
    ...lyricsData
  }
}

export default {
  command: ['lirik'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'lirik' }) => {
    const cmd = String(command || 'lirik').toLowerCase()
    const rawText = String(text || m?.text || '')
    const isSyncMode =
      /^(lrc|liriksync|lyricsync)$/i.test(cmd) || /--(lrc|sync)/i.test(rawText)
    const query = rawText.replace(/--(lrc|sync)/gi, '').trim()

    if (!query) {
      return m.reply(
        `Masukkan judul lagu atau nama penyanyi!\n\n` +
          `*Contoh:*\n` +
          `• ${prefix}lirik Hindia Evaluasi\n` +
          `• ${prefix}lrc NIKI Lowkey _(lirik dengan timestamp)_`
      )
    }

    await setReact(m, conn, '🎵')

    try {
      const result = await searchLyrics(query, { synced: true })
      const { track, lyrics, synced_lyrics, language, explicit } = result

      const selectedLyrics = isSyncMode ? synced_lyrics || lyrics : lyrics || synced_lyrics

      if (!selectedLyrics) {
        await setReact(m, conn, '❌')
        return m.reply(`❌ Lirik untuk lagu *${track.title} - ${track.artist}* tidak tersedia.`)
      }

      const modeLabel = isSyncMode
        ? synced_lyrics
          ? 'Synced LRC'
          : 'Plain (LRC tidak tersedia)'
        : 'Plain Lyrics'

      const header =
        `🎶 *MUSIXMATCH LYRICS*\n\n` +
        `📌 *Judul:* ${track.title}${explicit ? ' [E]' : ''}\n` +
        `👤 *Artis:* ${track.artist}\n` +
        `💿 *Album:* ${track.album || '-'}\n` +
        `⏱️ *Durasi:* ${track.duration_formatted}\n` +
        (language ? `🌐 *Bahasa:* ${language.toUpperCase()}\n` : '') +
        `📝 *Format:* ${modeLabel}\n` +
        `────────────────────\n\n`

      const fullMessage = header + selectedLyrics

      if (track.cover && fullMessage.length <= 3500) {
        await sendMediaOrText(
          m,
          conn,
          {
            image: track.cover,
            caption: fullMessage
          },
          fullMessage
        )
      } else if (track.cover) {
        await sendMediaOrText(
          m,
          conn,
          {
            image: track.cover,
            caption: header.trim()
          },
          header.trim()
        )
        await m.reply(selectedLyrics)
      } else {
        await m.reply(fullMessage)
      }

      await setReact(m, conn, '✅')
    } catch (err) {
      console.error('[LIRIK ERROR]', err)
      await setReact(m, conn, '❌')
      await m.reply(`❌ Gagal mencari lirik.\n\n${err?.message || err}`)
    }
  }
}