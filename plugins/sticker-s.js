import config from '../config.js'
import { writeExifImg, writeExifVid } from '../lib/exif.js'

const URL_REGEX = /^https?:\/\/\S+$/i

function pickMediaTarget(m) {
  const candidates = [m, m?.quoted].filter(Boolean)
  for (const item of candidates) {
    const mtype = String(item?.mtype || '')
    const msg = item?.msg || item?.message?.[mtype] || {}
    if (/imageMessage|videoMessage|stickerMessage|lottieStickerMessage/i.test(mtype)) {
      return { item, mtype, msg }
    }
  }
  return null
}

function parsePackAuthor(text = '', m = null) {
  const raw = String(text || '').trim()
  if (raw.includes('|')) {
    const [pack, author] = raw.split('|')
    return {
      packname: String(pack || '').trim() || config.packname || config.botName || 'ZapoBot',
      author: String(author || '').trim() || config.author || 'Owner'
    }
  }
  const pushName = m?.pushName || m?.name
  return {
    packname: config.packname || config.botName || 'ZapoBot',
    author: raw || config.author || pushName || 'Owner'
  }
}

export default {
  command: ['s'],
  execute: async (conn, m, { text = '' }) => {
    const meta = parsePackAuthor(text, m)
    const trimmedText = String(text || '').trim()

    const target = pickMediaTarget(m)
    if (!target) {
      if (URL_REGEX.test(trimmedText)) {
        try {
          const isVid = /\.(mp4|webm|gif)(\?.*)?$/i.test(trimmedText)
          if (isVid && typeof conn.sendVideoAsSticker === 'function') {
            await conn.sendVideoAsSticker(m.chat, trimmedText, m, meta)
            return
          }
          if (typeof conn.sendImageAsSticker === 'function') {
            await conn.sendImageAsSticker(m.chat, trimmedText, m, meta)
            return
          }
        } catch (err) {
          return m.reply(`Gagal membuat stiker dari URL: ${err?.message || err}`)
        }
      }
      return m.reply('Kirim atau reply gambar/video (atau URL) dengan caption *.s*.')
    }

    const { item, mtype, msg } = target
    const isVideo = /videoMessage/i.test(mtype)
    const isSticker = /stickerMessage|lottieStickerMessage/i.test(mtype)

    let buffer = null
    if (typeof item.download === 'function') {
      buffer = await item.download(false)
    } else if (typeof conn.downloadM === 'function') {
      buffer = await conn.downloadM(msg, mtype, false)
    }

    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      return m.reply('Media tidak bisa diunduh. Coba kirim ulang medianya.')
    }

    if (isSticker) {
      if (typeof conn.sendImageAsSticker === 'function') {
        await conn.sendImageAsSticker(m.chat, buffer, m, meta)
        return
      }
    }

    const webpBuffer = isVideo
      ? await writeExifVid(buffer, meta)
      : await writeExifImg(buffer, meta)

    await conn.sendMessage(
      m.chat,
      {
        sticker: webpBuffer,
        mimetype: 'image/webp'
      },
      { quoted: m }
    )
  }
}