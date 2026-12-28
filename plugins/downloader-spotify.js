const BASE = 'https://spotsaver.net'

const HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Referer: 'https://spotsaver.net/',
  Origin: 'https://spotsaver.net'
}

function buildSearchUrl(input) {
  if (/open\.spotify\.com/i.test(input)) {
    return `${BASE}/api/spotify/?url=${encodeURIComponent(input)}`
  }
  return `${BASE}/api/spotify/?q=${encodeURIComponent(input)}`
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms + Math.random() * 500))
}

export async function searchSpotify(input) {
  const url = buildSearchUrl(input)
  const res = await fetch(url, {
    headers: { 'User-Agent': HEADERS['User-Agent'] },
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Search failed: ${res.status} ${res.statusText} ${body}`)
  }
  return res.json()
}

export async function getYoutubeId(title, artist) {
  const res = await fetch(`${BASE}/api/get-id/`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ title, artist }),
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok) throw new Error(`GetId failed: ${res.status}`)
  return res.json()
}

export async function getDownloadUrl(videoId, candidateIds, title, retry = 0) {
  const res = await fetch(`${BASE}/api/download/`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      videoId,
      candidateIds: candidateIds || [],
      format: 'mp3',
      title
    }),
    signal: AbortSignal.timeout(60000)
  })
  if (res.status === 429 && retry < 2) {
    await delay(5000)
    return getDownloadUrl(videoId, candidateIds, title, retry + 1)
  }
  if (!res.ok) throw new Error(`Convert failed: ${res.status}`)
  return res.json()
}

export async function downloadSpotifyTrack(query) {
  const data = await searchSpotify(query)
  const items = Array.isArray(data?.items) ? data.items : []

  if (items.length === 0) {
    throw new Error('Lagu tidak ditemukan.')
  }

  const item = items[0]
  const title = item.title || 'Unknown'
  const artist = item.artist || 'Unknown'
  const fullTitle = `${artist} - ${title}`
  const coverUrl = item.cover || item.thumbnail || item.image || ''

  let videoId = item.videoId
  let candidateIds = []

  if (!videoId) {
    const idResult = await getYoutubeId(title, artist)
    if (idResult?.success) {
      videoId = idResult.videoId
      candidateIds = idResult.candidateIds || []
    }
  }

  if (!videoId) {
    throw new Error('Gagal mendapatkan ID video untuk lagu tersebut.')
  }

  await delay(1500)
  const dlResult = await getDownloadUrl(videoId, candidateIds, title)
  const downloadUrl =
    dlResult?.downloadUrl || dlResult?.url || dlResult?.fileUrl || dlResult?.mediaUrl

  if (!downloadUrl) {
    throw new Error('Gagal mendapatkan link unduhan audio.')
  }

  return {
    title,
    artist,
    fullTitle,
    coverUrl,
    downloadUrl
  }
}

async function safeReact(conn, m, emoji) {
  if (!emoji) return
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
    return
  }
  const key = m?.raw?.key || m?.key
  if (conn && typeof conn.sendMessage === 'function' && key) {
    await conn
      .sendMessage(m.chat, { react: { text: emoji, key } }, { quoted: m })
      .catch(() => {})
  }
}

export default {
  command: ['spotify', 'spdl'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'spotify' }) => {
    const input = String(text || m?.text || '').trim()
    if (!input) {
      return m.reply(
        `Masukkan link Spotify atau judul lagu!\n\n` +
          `Contoh:\n` +
          `• ${prefix + command} https://open.spotify.com/track/...\n` +
          `• ${prefix + command} Tulus Hati-Hati di Jalan`
      )
    }

    await safeReact(conn, m, '⏳')
    try {
      const track = await downloadSpotifyTrack(input)
      const safeFileName = `${track.fullTitle.replace(/[\\/:*?"<>|]/g, '')}.mp3`

      const caption =
        `🎧 *SPOTIFY AUDIO DOWNLOADER*\n\n` +
        `📌 *Judul:* ${track.title}\n` +
        `👤 *Artist:* ${track.artist}\n` +
        `_Mengirim audio MP3..._`

      if (track.coverUrl && /^https?:\/\//i.test(track.coverUrl)) {
        await conn.sendMessage(
          m.chat,
          {
            image: track.coverUrl,
            caption
          },
          { quoted: m }
        )
      } else {
        await m.reply(caption)
      }

      if (typeof m.Audio === 'function') {
        await m.Audio(track.downloadUrl, {
          mimetype: 'audio/mpeg',
          fileName: safeFileName
        })
      } else {
        await conn.sendMessage(
          m.chat,
          {
            audio: track.downloadUrl,
            mimetype: 'audio/mpeg',
            fileName: safeFileName
          },
          { quoted: m }
        )
      }

      await safeReact(conn, m, '✅')
    } catch (err) {
      await safeReact(conn, m, '❌')
      console.error('[SPOTIFY ERROR]', err)
      await m.reply(`❌ Gagal memproses permintaan Spotify.\n\n${err?.message || err}`)
    }
  }
}