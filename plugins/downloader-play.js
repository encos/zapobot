import axios from 'axios'
import https from 'node:https'
import crypto from 'node:crypto'

// Key bypass AES-128-CBC SaveTube
const KEY = Buffer.from('C5D58EF67A7584E4A29F6C35BBC4EB12', 'hex')

// Naikkan batas header HTTP menjadi 128 KB agar tidak kena Header overflow
const httpsTransport = {
  request(options, callback) {
    return https.request({ ...options, maxHeaderSize: 131072 }, callback)
  }
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

function isYoutubeUrl(str) {
  const pattern = /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be|music\.youtube\.com)\/.+$/
  return pattern.test(String(str || '').trim())
}

function extractVideoId(url) {
  const match = String(url || '').match(/(?:v=|youtu\.be\/|shorts\/|live\/)([a-zA-Z0-9_-]{11})/)
  return match ? match[1] : null
}

function parseDurationToSeconds(timestamp) {
  if (!timestamp) return 0
  const parts = String(timestamp).split(':').map(Number)
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((acc, val) => acc * 60 + val, 0)
}

function extractVideosFromData(root) {
  const renderers = []

  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node.videoRenderer?.videoId) {
      renderers.push(node.videoRenderer)
    }
    for (const key of Object.keys(node)) {
      if (key !== 'videoRenderer') walk(node[key])
    }
  }

  walk(root)

  return renderers.map((v) => {
    const timestamp = v.lengthText?.simpleText || ''
    return {
      videoId: v.videoId,
      url: `https://www.youtube.com/watch?v=${v.videoId}`,
      title: v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || '',
      timestamp,
      seconds: parseDurationToSeconds(timestamp),
      channel: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || '-'
    }
  })
}

async function searchYouTube(query) {
  try {
    const res = await axios.post(
      'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
      {
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260101.00.00',
            hl: 'id',
            gl: 'ID'
          }
        },
        query
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': BROWSER_UA
        },
        transport: httpsTransport,
        timeout: 30000
      }
    )

    const videos = extractVideosFromData(res.data)
    if (videos.length > 0) return videos
  } catch (err) {
    console.warn('[PLAY SEARCH INNERTUBE FALLBACK]', err.message)
  }

  try {
    const res = await axios.get(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=id&gl=ID`,
      {
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
        },
        transport: httpsTransport,
        timeout: 30000
      }
    )

    const html = typeof res.data === 'string' ? res.data : ''
    const match = html.match(/var ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s)
    if (!match) throw new Error('ytInitialData tidak ditemukan di halaman YouTube')

    const parsed = JSON.parse(match[1])
    return extractVideosFromData(parsed)
  } catch (err) {
    throw new Error(`Pencarian YouTube gagal: ${err.message}`)
  }
}

function decryptPayload(b64) {
  try {
    const buf = Buffer.from(String(b64 || '').replace(/\s/g, ''), 'base64')
    if (buf.length < 17) throw new Error('Payload terlalu pendek')

    const iv = buf.subarray(0, 16)
    const cipherText = buf.subarray(16)
    const decipher = crypto.createDecipheriv('aes-128-cbc', KEY, iv)
    const plain = Buffer.concat([decipher.update(cipherText), decipher.final()])

    return JSON.parse(plain.toString('utf8'))
  } catch (e) {
    throw new Error(`Gagal mendekripsi payload SaveTube: ${e.message}`)
  }
}

async function getRandomCdn() {
  const res = await axios.get('https://media.savetube.vip/api/random-cdn', {
    transport: httpsTransport,
    timeout: 90000
  })
  if (!res.data?.cdn) throw new Error('CDN tidak ditemukan dari SaveTube')
  return res.data.cdn
}

async function fetchSaveTubeInfo(url) {
  const cdn = await getRandomCdn()
  const res = await axios.post(
    `https://${cdn}/v2/info`,
    { url },
    {
      headers: { 'Content-Type': 'application/json' },
      transport: httpsTransport,
      timeout: 90000
    }
  )

  if (!res.data?.status) {
    throw new Error(res.data?.message || 'Gagal mengambil info video')
  }
  return decryptPayload(res.data.data)
}

async function requestSaveTubeDownload(key, quality = '128') {
  const cdn = await getRandomCdn()
  const res = await axios.post(
    `https://${cdn}/download`,
    { downloadType: 'audio', quality, key },
    {
      headers: { 'Content-Type': 'application/json' },
      transport: httpsTransport,
      timeout: 90000
    }
  )

  if (!res.data?.status || !res.data.data?.downloadUrl) {
    throw new Error(res.data?.message || 'Gagal mendapatkan link download')
  }
  return res.data.data.downloadUrl
}

export default {
  command: ['play'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'play' }) => {
    const input = String(text || '').trim()
    if (!input) {
      return m.reply(
        `Masukkan link YouTube atau judul lagu!\n\n` +
          `Contoh:\n` +
          `• ${prefix + command} https://youtu.be/dQw4w9WgXcQ\n` +
          `• ${prefix + command} Alan Walker Faded`
      )
    }

    await safeReact(m, '⏳')

    try {
      await m.reply('⏳ Sedang memproses audio, mohon tunggu...')

      let targetUrl = ''
      let searchMode = 'url'
      let duration = '-'
      let channel = '-'

      if (isYoutubeUrl(input)) {
        const videoId = extractVideoId(input)
        targetUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : input
        searchMode = 'url'
      } else {
        const videos = await searchYouTube(input)
        const firstVideo = videos.find((v) => v.url && v.seconds > 0) || videos[0]

        if (!firstVideo?.url) {
          await safeReact(m, '❌')
          return m.reply('❌ Video tidak ditemukan di YouTube.')
        }

        targetUrl = firstVideo.url
        duration = firstVideo.timestamp || '-'
        channel = firstVideo.channel || '-'
        searchMode = 'search'
      }

      const info = await fetchSaveTubeInfo(targetUrl)
      const downloadUrl = await requestSaveTubeDownload(info.key, '128')

      const title = info.title || input
      const videoId = extractVideoId(targetUrl) || 'default'
      const thumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
      const safeFileName = `${title.replace(/[\\/:*?"<>|]/g, '') || 'audio'}.mp3`

      const caption =
        `🎵 *YOUTUBE AUDIO DOWNLOADER*\n\n` +
        `📌 *Judul:* ${title}\n` +
        `👤 *Channel:* ${channel}\n` +
        `⏱️ *Durasi:* ${duration}\n` +
        `🔎 *Mode:* ${searchMode === 'url' ? 'Direct URL' : 'Search'}\n` +
        `🔗 *Source:* ${targetUrl}\n\n` +
        `_Mengirim file audio MP3..._`

      try {
        await conn.sendMessage(
          m.chat,
          {
            image: thumb,
            caption
          },
          { quoted: m }
        )
      } catch {
        await m.reply(caption)
      }

      await conn.sendMessage(
        m.chat,
        {
          audio: downloadUrl,
          mimetype: 'audio/mpeg',
          fileName: safeFileName
        },
        { quoted: m }
      )

      await safeReact(m, '✅')
    } catch (e) {
      await safeReact(m, '❌')
      console.error('[PLAY ERROR]', e)
      await m.reply(`❌ Gagal memproses permintaan.\n\n${e?.message || e}`)
    }
  }
}