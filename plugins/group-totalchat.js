import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { areJidsSameUser } from '../lib/simple.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const chatStatsPath = path.resolve(__dirname, '../database/totalchat.json')

let statsCache = null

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

function loadStats() {
  if (statsCache && typeof statsCache === 'object') {
    return statsCache
  }
  try {
    if (fs.existsSync(chatStatsPath)) {
      const parsed = JSON.parse(fs.readFileSync(chatStatsPath, 'utf-8') || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        statsCache = parsed
        return statsCache
      }
    }
  } catch (err) {
    console.error('[TOTALCHAT LOAD ERR]', err?.message || err)
  }
  statsCache = {}
  return statsCache
}

function saveStats(data) {
  fs.mkdirSync(path.dirname(chatStatsPath), { recursive: true })
  const tmpPath = `${chatStatsPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8')
  fs.renameSync(tmpPath, chatStatsPath)
}

function resolveParticipantKey(conn, chatId, senderJid) {
  const normSender = normalizeJid(conn, senderJid)
  const participants = conn?.chats?.[chatId]?.metadata?.participants
  if (Array.isArray(participants)) {
    const match = participants.find((p) => {
      const candidates = [p?.id, p?.jid, p?.phoneNumber, p?.lid].filter(Boolean)
      return candidates.some((c) => areJidsSameUser(c, normSender) || normalizeJid(conn, c) === normSender)
    })
    if (match) {
      return normalizeJid(conn, match.id || match.jid || match.phoneNumber || match.lid || normSender)
    }
  }
  return normSender
}

function buildSafeMentions(chatId, jids = []) {
  const isLidChat = String(chatId || '').endsWith('@lid')
  return [...new Set(jids.filter(Boolean))].filter((jid) => !isLidChat || !jid.endsWith('@lid'))
}

function getMessageCategory(m) {
  const mtype = String(m?.mtype || '')
  if (mtype === 'imageMessage') return 'image'
  if (mtype === 'videoMessage') return 'video'
  if (mtype === 'audioMessage') return 'audio'
  if (mtype === 'stickerMessage' || mtype === 'lottieStickerMessage') return 'sticker'
  if (mtype === 'documentMessage') return 'document'
  return 'text'
}

export default {
  command: ['totalchat', 'resettotalchat'],
  group: true,
  before: async (conn, m) => {
    if (!m?.isGroup || !m?.chat || m.chat === 'status@broadcast') return
    if (!m.message || m.mtype === 'protocolMessage' || m.mtype === 'senderKeyDistributionMessage') return

    const stats = loadStats()
    const chatId = m.chat
    const senderKey = resolveParticipantKey(conn, chatId, m.sender)
    if (!senderKey) return

    if (!stats[chatId] || typeof stats[chatId] !== 'object') {
      stats[chatId] = { total: 0, users: {} }
    }
    if (!stats[chatId].users || typeof stats[chatId].users !== 'object') {
      stats[chatId].users = {}
    }

    const prev = stats[chatId].users[senderKey] || {
      name: m.name || m.pushName || formatTag(senderKey),
      total: 0,
      text: 0,
      image: 0,
      video: 0,
      audio: 0,
      sticker: 0,
      document: 0,
      lastSeen: 0
    }

    const category = getMessageCategory(m)
    prev.name = m.name || m.pushName || prev.name || formatTag(senderKey)
    prev.total += 1
    prev[category] = (prev[category] || 0) + 1
    prev.lastSeen = Date.now()

    stats[chatId].users[senderKey] = prev
    stats[chatId].total = (stats[chatId].total || 0) + 1
    saveStats(stats)
  },
  execute: async (conn, m, { command, args = [], isAdmin }) => {
    const chatId = m.chat
    const stats = loadStats()
    const chatStats = stats[chatId] || { total: 0, users: {} }

    if (command === 'resettotalchat') {
      if (!isAdmin && !m.isOwner) {
        return m.reply('Hanya Admin grup atau Owner yang bisa mereset total chat.')
      }
      delete stats[chatId]
      saveStats(stats)
      return m.reply('Statistik total chat di grup ini telah direset.')
    }

    const entries = Object.entries(chatStats.users || {})
      .map(([jid, data]) => ({ jid, ...data }))
      .sort((a, b) => (b.total || 0) - (a.total || 0))

    if (!entries.length) {
      return m.reply('Belum ada data chat yang tercatat di grup ini.')
    }

    const limit = Math.min(Math.max(parseInt(args[0], 10) || 15, 1), 30)
    const top = entries.slice(0, limit)
    const mentions = buildSafeMentions(chatId, top.map((u) => u.jid))

    const lines = top.map((u, i) => {
      const tag = formatTag(u.jid)
      const label = u.name && u.name !== tag ? `${u.name} (${tag})` : tag
      return `${i + 1}. ${label} — *${u.total}* chat`
    })

    const groupName = conn?.chats?.[chatId]?.subject || 'Grup'
    const text = [
      `📊 *Total Chat — ${groupName}*`,
      `Total pesan tercatat: *${chatStats.total || 0}*`,
      `Anggota aktif: *${entries.length}*`,
      '',
      ...lines
    ].join('\n')

    return conn.sendMessage(chatId, { text, mentions }, { quoted: m })
  }
}