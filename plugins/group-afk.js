import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { areJidsSameUser } from '../lib/simple.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const afkDbPath = path.resolve(__dirname, '../database/afk.json')

let afkCache = null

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

function formatDuration(ms = 0) {
  const sec = Math.max(1, Math.floor(Number(ms || 0) / 1000))
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const minutes = Math.floor((sec % 3600) / 60)
  const seconds = sec % 60

  const parts = []
  if (days) parts.push(`${days}h`)
  if (hours) parts.push(`${hours}j`)
  if (minutes) parts.push(`${minutes}m`)
  if (seconds || !parts.length) parts.push(`${seconds}d`)
  return parts.join(' ')
}

function loadAfkStore() {
  if (afkCache && typeof afkCache === 'object') {
    return afkCache
  }
  try {
    if (fs.existsSync(afkDbPath)) {
      const parsed = JSON.parse(fs.readFileSync(afkDbPath, 'utf-8') || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        afkCache = parsed
        return afkCache
      }
    }
  } catch (err) {
    console.error('[AFK DB LOAD ERR]', err?.message || err)
  }
  afkCache = {}
  return afkCache
}

function saveAfkStore(store) {
  fs.mkdirSync(path.dirname(afkDbPath), { recursive: true })
  const tmpPath = `${afkDbPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8')
  fs.renameSync(tmpPath, afkDbPath)
}

function getChatAfkMap(store, chatId) {
  if (!store[chatId] || typeof store[chatId] !== 'object') {
    store[chatId] = {}
  }
  return store[chatId]
}

function findAfkEntry(conn, chatMap, targetJid) {
  const normTarget = normalizeJid(conn, targetJid)
  if (!normTarget) return null

  if (chatMap[normTarget]) {
    return { key: normTarget, entry: chatMap[normTarget] }
  }

  for (const [key, entry] of Object.entries(chatMap)) {
    if (!entry) continue
    if (
      areJidsSameUser(key, normTarget) ||
      normalizeJid(conn, key).split('@')[0] === normTarget.split('@')[0]
    ) {
      return { key, entry }
    }
  }
  return null
}

function buildSafeMentions(chatId, jids = []) {
  const isLidChat = String(chatId || '').endsWith('@lid')
  return [...new Set(jids.filter(Boolean))].filter(
    (jid) => !isLidChat || !jid.endsWith('@lid')
  )
}

function isAfkCommand(text = '') {
  const trimmed = String(text || '').trim()
  return /^[.!#/$]?\s*afk(\s|$)/i.test(trimmed)
}

export default {
  command: ['afk'],
  group: true,
  before: async (conn, m) => {
    if (!m?.isGroup || !m?.chat || m.chat === 'status@broadcast') return
    if (!m.message || m.mtype === 'protocolMessage' || m.mtype === 'senderKeyDistributionMessage') return

    const body = String(m.body || m.text || '').trim()
    const store = loadAfkStore()
    const chatMap = store[m.chat]
    if (!chatMap || typeof chatMap !== 'object') return

    let changed = false
    const senderJid = normalizeJid(conn, m.sender)

    // 1. Jika pengirim sedang AFK dan mengirim pesan selain perintah .afk -> otomatis berhenti AFK
    if (senderJid && !isAfkCommand(body)) {
      const foundSelf = findAfkEntry(conn, chatMap, senderJid)
      if (foundSelf) {
        const duration = formatDuration(Date.now() - Number(foundSelf.entry.since || Date.now()))
        const reason = foundSelf.entry.reason || 'Tanpa alasan'
        delete chatMap[foundSelf.key]
        changed = true

        const mentions = buildSafeMentions(m.chat, [senderJid])
        await conn
          .sendMessage(
            m.chat,
            {
              text: `Selamat datang kembali ${formatTag(senderJid)}! Kamu berhenti AFK (${reason}) setelah *${duration}*.`,
              mentions
            },
            { quoted: m }
          )
          .catch(() => {})
      }
    }

    // 2. Cek user yang di-mention atau di-reply apakah sedang AFK
    const targetJids = new Set()
    for (const jid of m.mentionedJid || []) {
      const norm = normalizeJid(conn, jid)
      if (norm) targetJids.add(norm)
    }
    const quotedSender = normalizeJid(conn, m.quoted?.sender || m.quoted?.participant || '')
    if (quotedSender) {
      targetJids.add(quotedSender)
    }

    const notified = []
    const mentionTargets = []

    for (const target of targetJids) {
      if (senderJid && areJidsSameUser(target, senderJid)) continue
      const found = findAfkEntry(conn, chatMap, target)
      if (!found) continue

      const duration = formatDuration(Date.now() - Number(found.entry.since || Date.now()))
      const reason = found.entry.reason || 'Tanpa alasan'
      notified.push(`${formatTag(found.key)} — *${reason}* (${duration} lalu)`)
      mentionTargets.push(found.key)
    }

    if (notified.length) {
      const mentions = buildSafeMentions(m.chat, mentionTargets)
      await conn
        .sendMessage(
          m.chat,
          {
            text: `Jangan ganggu, sedang AFK:\n${notified.join('\n')}`,
            mentions
          },
          { quoted: m }
        )
        .catch(() => {})
    }

    if (changed) {
      if (Object.keys(chatMap).length === 0) {
        delete store[m.chat]
      }
      saveAfkStore(store)
    }
  },
  execute: async (conn, m, { text = '' }) => {
    const chatId = m.chat
    const senderJid = normalizeJid(conn, m.sender)
    if (!senderJid) return m.reply('JID pengirim tidak valid.')

    const reason = String(text || '').trim() || 'Tanpa alasan'
    const store = loadAfkStore()
    const chatMap = getChatAfkMap(store, chatId)

    // Bersihkan alias lama jika ada sebelum menyimpan entri baru
    for (const key of Object.keys(chatMap)) {
      if (areJidsSameUser(key, senderJid)) {
        delete chatMap[key]
      }
    }

    chatMap[senderJid] = {
      name: m.pushName || m.name || formatTag(senderJid),
      reason,
      since: Date.now()
    }

    saveAfkStore(store)

    const mentions = buildSafeMentions(chatId, [senderJid])
    return conn.sendMessage(
      chatId,
      {
        text: `${formatTag(senderJid)} sekarang *AFK*\nAlasan: *${reason}*`,
        mentions
      },
      { quoted: m }
    )
  }
}