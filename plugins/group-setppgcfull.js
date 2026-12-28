import { Jimp } from 'jimp'

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

function pickImageTarget(m) {
  const candidates = [m?.quoted, m].filter(Boolean)
  for (const item of candidates) {
    const mtype = String(item?.mtype || '')
    const msg = item?.msg || item?.message?.[mtype] || {}
    const mime = String(msg?.mimetype || item?.mimetype || '').toLowerCase()
    if (
      /^image\/(png|jpe?g|webp)$/i.test(mime) ||
      /imageMessage/i.test(mtype) ||
      Boolean(item?.message?.imageMessage || item?.msg?.imageMessage)
    ) {
      return { item, mtype, msg }
    }
  }
  return null
}

async function applyGroupProfilePicture(conn, chatId, buffer) {
  if (typeof conn?.updateProfilePicture === 'function') {
    return conn.updateProfilePicture(chatId, buffer)
  }
  if (typeof conn?.setProfilePicture === 'function') {
    return conn.setProfilePicture(chatId, buffer)
  }
  if (typeof conn?.query === 'function') {
    return conn.query({
      tag: 'iq',
      attrs: {
        target: chatId,
        to: '@g.us',
        type: 'set',
        xmlns: 'w:profile:picture'
      },
      content: [
        {
          tag: 'picture',
          attrs: { type: 'image' },
          content: buffer
        }
      ]
    })
  }
  throw new Error('Wrapper koneksi tidak mendukung pembaruan foto profil grup.')
}

export default {
  command: ['setppgcfull'],
  group: true,
  admin: true,
  botAdmin: true,
  execute: async (conn, m, { prefix = '.', command = 'setppgcfull', isAdmin, isBotAdmin }) => {
    if (!m?.isGroup) {
      return m.reply('❌ Perintah ini hanya dapat digunakan di dalam grup!')
    }
    if (!isAdmin && !m?.isOwner) {
      return m.reply('❌ Perintah ini hanya dapat digunakan oleh *Admin Grup*!')
    }
    if (!isBotAdmin) {
      return m.reply('❌ Bot harus menjadi *Admin* untuk mengubah foto profil grup!')
    }

    const target = pickImageTarget(m)
    if (!target) {
      return m.reply(`⚠️ Kirim atau reply gambar dengan perintah *${prefix + command}*`)
    }

    try {
      await safeReact(m, '⏳')
      await m.reply('⏳ Sedang memproses foto profil full...')

      const { item, mtype, msg } = target
      let media = null

      if (typeof item.download === 'function') {
        media = await item.download(false)
      } else if (typeof conn?.downloadM === 'function') {
        media = await conn.downloadM(msg, mtype, false)
      } else if (typeof m?.download === 'function') {
        media = await m.download(false)
      }

      if (!Buffer.isBuffer(media) || media.length === 0) {
        await safeReact(m, '❌')
        return m.reply('❌ Gagal mengunduh gambar. Coba lagi.')
      }

      const image = await Jimp.read(media)
      const width = image.bitmap.width
      const height = image.bitmap.height
      const max = Math.max(width, height)

      // Kanvas persegi 1:1 agar gambar panjang tidak terpotong
      const canvas = new Jimp({ width: max, height: max, color: 0x00000000 })
      const x = Math.floor((max - width) / 2)
      const y = Math.floor((max - height) / 2)
      canvas.composite(image, x, y)
      canvas.resize({ w: 720, h: 720 })

      const resized = await canvas.getBuffer('image/jpeg')
      await applyGroupProfilePicture(conn, m.chat, resized)

      await safeReact(m, '✅')
      return m.reply('✅ Foto profil grup (full/panjang) berhasil diperbarui!')
    } catch (e) {
      await safeReact(m, '❌')
      console.error('[SETPPGCFULL ERR]', e)
      return m.reply(`❌ Terjadi kesalahan: ${e?.message || e}`)
    }
  }
}