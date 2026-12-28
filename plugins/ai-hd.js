import axios from 'axios'
import FormData from 'form-data'

const VALID_SIZES = ['low', 'medium', 'high']

async function ihancer(buffer, { method = 1, size = 'medium' } = {}) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new Error('Image buffer is required')
  }
  if (method < 1 || method > 4) {
    throw new Error('Available methods: 1, 2, 3, 4')
  }
  if (!VALID_SIZES.includes(size)) {
    throw new Error(`Available sizes: ${VALID_SIZES.join(', ')}`)
  }

  const form = new FormData()
  form.append('method', String(method))
  form.append('is_pro_version', 'false')
  form.append('is_enhancing_more', 'false')
  form.append('max_image_size', size)
  form.append('file', buffer, {
    filename: `zapo_${Date.now()}.jpg`,
    contentType: 'image/jpeg'
  })

  const { data } = await axios.post('https://ihancer.com/api/enhance', form, {
    headers: {
      ...form.getHeaders(),
      'accept-encoding': 'gzip',
      host: 'ihancer.com',
      'user-agent': 'Dart/3.5 (dart:io)'
    },
    responseType: 'arraybuffer',
    maxContentLength: 25 * 1024 * 1024,
    maxBodyLength: 25 * 1024 * 1024,
    timeout: 60000
  })

  const out = Buffer.from(data)
  if (!out.length) {
    throw new Error('Hasil enhance kosong dari server.')
  }
  return out
}

function pickImageTarget(m) {
  const candidates = [m?.quoted, m].filter(Boolean)
  for (const item of candidates) {
    const mtype = String(item?.mtype || '')
    const msg = item?.msg || item?.message?.[mtype] || {}
    const mime = String(msg?.mimetype || item?.mimetype || '').toLowerCase()
    if (
      mime.startsWith('image/') ||
      /imageMessage/i.test(mtype) ||
      Boolean(item?.message?.imageMessage || item?.msg?.imageMessage)
    ) {
      return { item, mtype, msg }
    }
  }
  return null
}

function parseHdArgs(args = [], text = '', m = null) {
  if (Array.isArray(args) && args.length > 0) return args
  const raw = String(text || m?.body || m?.text || '').trim()
  const parts = raw.split(/\s+/).filter(Boolean)
  if (parts.length > 0 && /^[.!#/$]?(hd|enhance|remini)$/i.test(parts[0])) {
    return parts.slice(1)
  }
  return parts
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

export default {
  command: ['hd'],
  execute: async (conn, m, { args = [], text = '', prefix = '.' }) => {
    try {
      const target = pickImageTarget(m)
      if (!target) {
        return m.reply(
          `Kirim gambar atau reply gambar dengan caption *${prefix}hd*\n\n` +
            `Method : 1, 2, 3, 4\n` +
            `Size   : low, medium, high\n` +
            `Contoh : *${prefix}hd 2 high*`
        )
      }

      await safeReact(m, '✨️')

      const { item, mtype, msg } = target
      let buffer = null

      if (typeof item.download === 'function') {
        buffer = await item.download(false)
      } else if (typeof conn.downloadM === 'function') {
        buffer = await conn.downloadM(msg, mtype, false)
      } else if (typeof m.download === 'function') {
        buffer = await m.download(false)
      }

      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Gagal mengunduh buffer gambar.')
      }

      const hdArgs = parseHdArgs(args, text, m)
      const parsedMethod = hdArgs[0] ? parseInt(hdArgs[0], 10) : 1
      const method = Number.isFinite(parsedMethod) ? parsedMethod : 1
      const size = String(hdArgs[1] || 'medium').toLowerCase()

      const enhanced = await ihancer(buffer, { method, size })

      const caption =
        `Image Enhanced Successfully\n` +
        `Method        : ${method}\n` +
        `Size          : ${size}\n` +
        `Original Size : ${(buffer.length / 1024).toFixed(2)} KB\n` +
        `Enhanced Size : ${(enhanced.length / 1024).toFixed(2)} KB`

      if (typeof m.Image === 'function') {
        await m.Image(enhanced, caption)
      } else {
        await conn.sendMessage(
          m.chat,
          {
            image: enhanced,
            mimetype: 'image/jpeg',
            caption
          },
          { quoted: m }
        )
      }

      await safeReact(m, '✅')
    } catch (e) {
      await safeReact(m, '❌')
      console.error('[HD ERROR]', e)
      await m.reply(`❌ ${e?.message || String(e)}`)
    }
  }
}