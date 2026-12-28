import axios from 'axios'
import https from 'node:https'

// Naikkan batas header HTTP menjadi 128 KB agar tidak kena Header overflow
const httpsTransport = {
  request(options, callback) {
    return https.request({ ...options, maxHeaderSize: 131072 }, callback)
  }
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MAX_VIDEO_BYTES = 50 * 1024 * 1024
const MAX_AUDIO_BYTES = 25 * 1024 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_DELAY_MS = 3000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

async function replyText(m, str) {
  try {
    return await m.reply(str)
  } catch {
    return m.reply({ type: 'text', text: str })
  }
}

// Unduh file ke buffer (zapo-js mengirim media dari buffer)
async function downloadBuffer(url, maxBytes) {
  const fullUrl = String(url || '').startsWith('/') ? `https://www.tikwm.com${url}` : url
  const res = await axios.get(fullUrl, {
    responseType: 'arraybuffer',
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    transport: httpsTransport,
    timeout: 90000
  })
  return Buffer.from(res.data)
}

function formatNumber(number) {
  if (typeof number !== 'number') return '0'
  return number.toLocaleString('id-ID')
}

function formatDuration(seconds) {
  if (!seconds) return '00:00'
  const m = Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')
  const s = Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0')
  return `${m}:${s}`
}

function buildCaption(header, info) {
  const author = info.author?.nickname || info.author?.unique_id || '-'
  return (
    `# *${header}*\n\n` +
    `> *Judul:* ${info.title || 'Tanpa Judul'}\n` +
    `> *Region:* ${info.region || '-'}\n` +
    `> *Durasi:* ${formatDuration(info.duration)}\n` +
    `> *Views:* ${formatNumber(info.play_count)}\n` +
    `> *Komentar:* ${formatNumber(info.comment_count)}\n` +
    `> *Share:* ${formatNumber(info.share_count)}\n` +
    `> *Uploader:* ${author}`
  )
}

export default {
  command: ['tt'],
  execute: async (conn, m, { text = '', args = [], prefix = '.', command = 'tt' }) => {
    const cmdLabel = `${prefix}${command || 'tt'}`
    const rawInput = String(
      text ||
        (Array.isArray(args) ? args.join(' ') : '') ||
        m.quoted?.text ||
        ''
    ).trim()

    if (!rawInput) {
      await replyText(
        m,
        `*TIKTOK DOWNLOADER*\n` +
          `> _*• Search:*_ \`${cmdLabel} [query]\`\n` +
          `> _*• Download:*_ \`${cmdLabel} [link]\`\n\n` +
          `*C O N T O H:*\n` +
          `> *• ${cmdLabel}* cosplayer\n` +
          `> *• ${cmdLabel}* \`https://vt.tiktok.com/xxxxx\``
      )
      return
    }

    const regex =
      /(https:\/\/(vt|vm)\.tiktok\.com\/[^\s]+|https:\/\/www\.tiktok\.com\/@[\w.-]+\/video\/\d+)/i
    const parseUrl = rawInput.match(regex)?.[0]

    try {
      await safeReact(m, '⏳')

      if (parseUrl) {
        const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(parseUrl)}&hd=1`
        const { data: res } = await axios.get(apiUrl, {
          headers: { 'User-Agent': BROWSER_UA },
          transport: httpsTransport,
          timeout: 30000
        })

        const info = res?.data
        if (!info) {
          throw new Error(res?.msg || 'Gagal mengambil data dari TikTok.')
        }

        const caption = buildCaption('TIKTOK DOWNLOADER', info)
        await replyText(m, `${caption}\n\n_Mengirim media..._`)

        if (Array.isArray(info.images) && info.images.length > 0) {
          for (let i = 0; i < info.images.length; i++) {
            const imgBuf = await downloadBuffer(info.images[i], MAX_IMAGE_BYTES)
            if (typeof m.Image === 'function') {
              await m.Image(imgBuf)
            } else {
              await conn.sendMessage(m.chat, { image: imgBuf }, { quoted: m })
            }
            if (i < info.images.length - 1) {
              await sleep(IMAGE_DELAY_MS)
            }
          }
        } else if (info.hdplay || info.play) {
          const videoUrl = info.hdplay || info.play
          const videoBuf = await downloadBuffer(videoUrl, MAX_VIDEO_BYTES)
          if (typeof m.Video === 'function') {
            await m.Video(videoBuf)
          } else {
            await conn.sendMessage(m.chat, { video: videoBuf }, { quoted: m })
          }
        } else {
          throw new Error('Media video atau gambar tidak ditemukan.')
        }

        const audioUrl = info.music_info?.play || info.music
        if (audioUrl) {
          const audioBuf = await downloadBuffer(audioUrl, MAX_AUDIO_BYTES)
          if (typeof m.Audio === 'function') {
            await m.Audio(audioBuf)
          } else {
            await conn.sendMessage(
              m.chat,
              { audio: audioBuf, mimetype: 'audio/mpeg' },
              { quoted: m }
            )
          }
        } else {
          await replyText(m, 'Musik tidak ditemukan, hanya mengirimkan media utama.')
        }

        await safeReact(m, '✅')
      } else {
        const searchUrl = `https://www.tikwm.com/api/feed/search?keywords=${encodeURIComponent(rawInput)}&count=1&cursor=0&web=1&hd=1`
        const { data: search } = await axios.get(searchUrl, {
          headers: { 'User-Agent': BROWSER_UA },
          transport: httpsTransport,
          timeout: 30000
        })

        const video = search?.data?.videos?.[0]
        if (!video) {
          throw new Error(`Video tidak ditemukan untuk pencarian "${rawInput}".`)
        }

        const caption = buildCaption('TIKTOK PLAYER', video)
        const videoUrl = video.hdplay || video.play
        if (!videoUrl) {
          throw new Error('Link video hasil pencarian tidak tersedia.')
        }

        const videoBuf = await downloadBuffer(videoUrl, MAX_VIDEO_BYTES)
        if (typeof m.Video === 'function') {
          await m.Video(videoBuf, caption)
        } else {
          await conn.sendMessage(m.chat, { video: videoBuf, caption }, { quoted: m })
        }

        await safeReact(m, '✅')
      }
    } catch (err) {
      await safeReact(m, '❌')
      console.error('[TT ERROR]', err)
      await replyText(
        m,
        `❌ Terjadi kesalahan saat memproses permintaan.\n\n*Pesan Error:* ${err?.message || err}`
      )
    }
  }
}