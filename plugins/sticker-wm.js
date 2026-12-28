import config from '../config.js'
import { writeExif } from '../lib/exif.js'

function pickQuotedOrSelfMedia(m) {
  const candidates = [m?.quoted, m].filter(Boolean)
  for (const item of candidates) {
    const mtype = String(item?.mtype || '')
    const msg = item?.msg || item?.message?.[mtype] || {}
    if (/stickerMessage|lottieStickerMessage|imageMessage|videoMessage/i.test(mtype)) {
      return { item, mtype, msg }
    }
  }
  return null
}

function parseWmArgs(text = '', m = null) {
  const raw = String(text || '').trim()
  if (!raw) {
    return {
      packname: config.packname || config.botName || 'ZapoBot',
      author: m?.pushName || m?.name || config.author || 'Owner'
    }
  }
  if (raw.includes('|')) {
    const [pack, author] = raw.split('|')
    return {
      packname: String(pack || '').trim() || config.packname || 'ZapoBot',
      author: String(author || '').trim() || ''
    }
  }
  return {
    packname: raw,
    author: ''
  }
}

export default {
  command: ['wm'],
  execute: async (conn, m, { text = '' }) => {
    const target = pickQuotedOrSelfMedia(m)
    if (!target) {
      return m.reply('Reply stiker/gambar/video lalu ketik *.wm packname|author*.')
    }

    const { item, mtype, msg } = target
    let buffer = null

    if (typeof item.download === 'function') {
      buffer = await item.download(false)
    } else if (typeof conn.downloadM === 'function') {
      buffer = await conn.downloadM(msg, mtype, false)
    }

    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      return m.reply('Gagal mengunduh stiker/media target.')
    }

    const meta = parseWmArgs(text, m)
    const mimetype =
      msg?.mimetype ||
      (/videoMessage/i.test(mtype)
        ? 'video/mp4'
        : /stickerMessage|lottieStickerMessage/i.test(mtype)
          ? 'image/webp'
          : 'image/jpeg')

    const webpBuffer = await writeExif({ data: buffer, mimetype }, meta)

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