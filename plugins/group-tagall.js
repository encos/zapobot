import { areJidsSameUser } from '../lib/simple.js'

function normalizeJid(conn, jid = '') {
  const raw = String(jid || '').trim()
  if (!raw) return ''
  if (typeof conn?.decodeJid === 'function') {
    return conn.decodeJid(raw)
  }
  return raw.replace(/:\d+@/, '@')
}

function formatTag(jid = '') {
  const clean = String(jid || '').split('@')[0].split(':')[0]
  return clean ? `@${clean}` : 'User'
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

export default {
  command: ['tagall'],
  group: true,
  admin: true,
  execute: async (conn, m, { text = '' }) => {
    const chatId = m.chat
    const participants = await getGroupParticipants(conn, chatId)

    if (!participants.length) {
      return m.reply('Metadata peserta grup belum tersedia. Coba ulangi beberapa saat lagi.')
    }

    const messageText = String(text || '').trim() || extractQuotedText(m) || 'Panggilan untuk semua anggota grup.'
    const mentions = buildSafeMentions(chatId, participants)
    const lines = participants.map((jid, idx) => `${idx + 1}. ${formatTag(jid)}`)

    const body = [
      `╔════════════════════════╗`,
      `║                            TAG ALL                           ║`,
      `╠════════════════════════╣`,
      `║ Pesan : ${messageText}`,
      `║ Total : ${participants.length} anggota`,
      `╚════════════════════════╝`,
      '',
      ...lines
    ].join('\n')

    return conn.sendMessage(
      chatId,
      { text: body, mentions },
      { quoted: m }
    )
  }
}