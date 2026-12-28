import { areJidsSameUser } from '../lib/simple.js'

function normalizeJid(conn, jid = '') {
  const raw = String(jid || '').trim()
  if (!raw) return ''
  if (typeof conn?.decodeJid === 'function') {
    return conn.decodeJid(raw)
  }
  return raw.replace(/:\d+@/, '@')
}

function extractQuotedText(m) {
  const q = m?.quoted
  if (!q) return ''
  if (typeof q.text === 'string' && q.text.trim()) return q.text.trim()
  const msg = q.message || q
  return String(
    msg?.conversation ||
      msg?.extendedTextMessage?.text ||
      msg?.imageMessage?.caption ||
      msg?.videoMessage?.caption ||
      ''
  ).trim()
}

async function getGroupParticipants(conn, chatId) {
  let meta = conn?.chats?.[chatId]?.metadata
  if (!meta && typeof conn?.groupMetadata === 'function') {
    try {
      meta = await conn.groupMetadata(chatId)
    } catch {
      meta = null
    }
  }

  const rawList = Array.isArray(meta?.participants) ? meta.participants : []
  const seen = []
  const out = []

  for (const p of rawList) {
    const candidates = [p?.id, p?.jid, p?.phoneNumber, p?.lid]
      .map((j) => normalizeJid(conn, j))
      .filter(Boolean)

    const primary =
      candidates.find((j) => j.endsWith('@s.whatsapp.net')) ||
      candidates[0] ||
      ''

    if (!primary) continue
    if (seen.some((existing) => candidates.some((c) => areJidsSameUser(existing, c)))) {
      continue
    }
    seen.push(primary)
    out.push(primary)
  }

  return out
}

function buildSafeMentions(chatId, jids = []) {
  const isLidChat = String(chatId || '').endsWith('@lid')
  return [...new Set(jids.filter(Boolean))].filter(
    (jid) => !isLidChat || !jid.endsWith('@lid')
  )
}

function pickQuotedMedia(m) {
  const q = m?.quoted
  if (!q) return null
  const mtype = String(q?.mtype || '')
  const msg = q?.msg || q?.message?.[mtype] || {}
  if (/imageMessage|videoMessage|stickerMessage|lottieStickerMessage/i.test(mtype)) {
    return { q, mtype, msg }
  }
  return null
}

export default {
  command: ['h'],
  group: true,
  admin: true,
  execute: async (conn, m, { text = '' }) => {
    const chatId = m.chat
    const participants = await getGroupParticipants(conn, chatId)

    if (!participants.length) {
      return m.reply('Metadata peserta grup belum tersedia. Coba ulangi beberapa saat lagi.')
    }

    const mentions = buildSafeMentions(chatId, participants)
    const caption = String(text || '').trim() || extractQuotedText(m) || 'Pengumuman grup.'

    const mediaTarget = pickQuotedMedia(m)
    if (mediaTarget) {
      const { q, mtype, msg } = mediaTarget
      let buffer = null

      if (typeof q.download === 'function') {
        buffer = await q.download(false).catch(() => null)
      } else if (typeof conn.downloadM === 'function') {
        buffer = await conn.downloadM(msg, mtype, false).catch(() => null)
      }

      if (Buffer.isBuffer(buffer) && buffer.length) {
        if (/stickerMessage|lottieStickerMessage/i.test(mtype)) {
          return conn.sendMessage(chatId, {
            sticker: buffer,
            mimetype: 'image/webp',
            mentions
          })
        }
        if (/videoMessage/i.test(mtype)) {
          return conn.sendMessage(chatId, {
            video: buffer,
            mimetype: msg?.mimetype || 'video/mp4',
            caption,
            mentions
          })
        }
        return conn.sendMessage(chatId, {
          image: buffer,
          mimetype: msg?.mimetype || 'image/jpeg',
          caption,
          mentions
        })
      }
    }

    return conn.sendMessage(chatId, {
      text: caption,
      mentions
    })
  }
}