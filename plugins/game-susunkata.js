import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import db, { toLidJid } from '../lib/database.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const jsonPath = path.resolve(__dirname, '../json/susunkata.json')

const GAME_KEY = 'susunkata'
const TIMEOUT_MS = 60_000
const REWARD_XP = 500

function normalizeText(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function similarityScore(a = '', b = '') {
  const s1 = normalizeText(a)
  const s2 = normalizeText(b)
  if (!s1 || !s2) return 0
  if (s1 === s2) return 1

  const bigrams = (s) => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    return set
  }

  const g1 = bigrams(s1)
  const g2 = bigrams(s2)
  if (!g1.size || !g2.size) return 0

  let intersect = 0
  for (const item of g1) {
    if (g2.has(item)) intersect++
  }
  return (2 * intersect) / (g1.size + g2.size)
}

function buildHint(answer = '') {
  const clean = String(answer).trim()
  if (!clean) return '-'
  return clean
    .split(/\s+/)
    .map((word) => {
      if (word.length <= 2) return `${word[0]}_`
      const chars = word.split('')
      return chars
        .map((ch, idx) => (idx === 0 || idx === chars.length - 1 ? ch : '_'))
        .join('')
    })
    .join(' ')
}

function shuffleWord(answer = '') {
  const words = String(answer).trim().toUpperCase().split(/\s+/)
  return words
    .map((word) => {
      const chars = word.replace(/[^A-Z0-9]/g, '').split('')
      if (chars.length <= 1) return chars.join('')

      const shuffled = [...chars]
      for (let attempt = 0; attempt < 10; attempt++) {
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1))
          ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
        }
        if (shuffled.join('') !== chars.join('')) break
      }
      return shuffled.join(' - ')
    })
    .join('   ')
}

function loadQuestions() {
  if (!fs.existsSync(jsonPath)) {
    throw new Error('File json/susunkata.json tidak ditemukan.')
  }
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('Data json/susunkata.json kosong atau tidak valid.')
  }
  return parsed.filter((item) => item && item.soal && item.jawaban)
}

function getSessions(conn) {
  conn._gameSessions = conn._gameSessions || {}
  conn._gameSessions[GAME_KEY] = conn._gameSessions[GAME_KEY] || {}
  return conn._gameSessions[GAME_KEY]
}

function extractQuotedId(m) {
  return (
    m?.quoted?.key?.id ||
    m?.quoted?.id ||
    m?.message?.extendedTextMessage?.contextInfo?.stanzaId ||
    null
  )
}

function awardXp(conn, sender, amount) {
  if (!db?.data?.users || !sender) return
  const userKey = toLidJid(sender, conn) || sender
  const prev = db.data.users[userKey] || {}
  db.data.users[userKey] = {
    ...prev,
    exp: (typeof prev.exp === 'number' ? prev.exp : 0) + amount
  }
  if (typeof db.scheduleSave === 'function') {
    db.scheduleSave(conn, 250)
  } else if (typeof db.write === 'function') {
    db.write(db.data, conn)
  }
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

export default {
  command: ['susunkata'],

  before: async (conn, m) => {
    if (!m || m.fromMe || !m.chat) return
    const sessions = getSessions(conn)
    const session = sessions[m.chat]
    if (!session) return

    const body = String(m.body || m.text || '').trim()
    if (!body) return

    const lower = normalizeText(body)
    const quotedId = extractQuotedId(m)
    const isReplyToQuestion = Boolean(quotedId && session.questionMsgId && quotedId === session.questionMsgId)
    const isSurrender = ['nyerah', 'menyerah', 'surrender'].includes(lower)
    const isHint = ['hint', 'clue', 'bantuan'].includes(lower)

    if (!isReplyToQuestion && !isSurrender && !isHint) return

    if (isHint) {
      await m.reply(`💡 Bantuan: *${buildHint(session.question.jawaban)}*`)
      return
    }

    if (isSurrender) {
      clearTimeout(session.timer)
      delete sessions[m.chat]
      await safeReact(m, '🏳️')
      await m.reply(`Yah, menyerah! Jawabannya adalah *${session.question.jawaban}*.`)
      return
    }

    const expected = String(session.question.jawaban).trim()
    if (normalizeText(body) === normalizeText(expected)) {
      clearTimeout(session.timer)
      delete sessions[m.chat]
      awardXp(conn, m.sender, session.reward)
      await safeReact(m, '🎉')
      await m.reply(
        `✅ *Benar!*\nJawaban: *${expected}*\nHadiah: *+${session.reward} XP*`
      )
      return
    }

    if (similarityScore(body, expected) >= 0.72) {
      await safeReact(m, '🤏')
      await m.reply('Dikit lagi! Coba perhatikan ejaannya.')
      return
    }

    await safeReact(m, '❌')
    await m.reply('Belum tepat, coba lagi!')
  },

  execute: async (conn, m, ctx = {}) => {
    const command = String(ctx.command || '').toLowerCase()
    const sessions = getSessions(conn)
    const chatId = m.chat

    if (command === 'hintskata') {
      const session = sessions[chatId]
      if (!session) return m.reply('Tidak ada sesi *Susun Kata* yang aktif di chat ini.')
      return m.reply(`💡 Bantuan: *${buildHint(session.question.jawaban)}*`)
    }

    if (command === 'nyerahskata') {
      const session = sessions[chatId]
      if (!session) return m.reply('Tidak ada sesi *Susun Kata* yang aktif di chat ini.')
      clearTimeout(session.timer)
      delete sessions[chatId]
      return m.reply(`🏳️ Sesi dihentikan. Jawabannya adalah *${session.question.jawaban}*.`)
    }

    if (sessions[chatId]) {
      return conn.sendMessage(
        chatId,
        { text: 'Masih ada soal *Susun Kata* yang belum terjawab di chat ini.' },
        { quoted: sessions[chatId].questionMsg || m }
      )
    }

    let questions
    try {
      questions = loadQuestions()
    } catch (err) {
      return m.reply(err.message)
    }

    await safeReact(m, '🧩')

    conn._gameRecentIds = conn._gameRecentIds || {}
    const recentIds = conn._gameRecentIds[GAME_KEY] || []
    const pool = questions.filter((q) => !recentIds.includes(String(q.index ?? q.soal)))
    const candidates = pool.length > 0 ? pool : questions
    const question = candidates[Math.floor(Math.random() * candidates.length)]

    const qKey = String(question.index ?? question.soal)
    conn._gameRecentIds[GAME_KEY] = [...recentIds.slice(-14), qKey]

    const scrambled = shuffleWord(question.jawaban)

    const caption = [
      '🧩 *SUSUN KATA*',
      '',
      `Soal: *${scrambled}*`,
      `Tipe: *${question.tipe || '-'}*`,
      `Waktu: *${Math.floor(TIMEOUT_MS / 1000)} detik*`,
      `Hadiah: *+${REWARD_XP} XP*`,
      '',
      'Balas pesan ini untuk menjawab.',
      'Ketik *hint* untuk bantuan atau *nyerah* untuk menyerah.'
    ].join('\n')

    const sentMsg = await conn.sendMessage(chatId, { text: caption }, { quoted: m })
    const questionMsgId = sentMsg?.key?.id || sentMsg?.id || null

    const timer = setTimeout(async () => {
      if (!sessions[chatId]) return
      delete sessions[chatId]
      try {
        await conn.sendMessage(
          chatId,
          { text: `⏰ Waktu habis!\nJawabannya adalah *${question.jawaban}*.` },
          { quoted: sentMsg || m }
        )
      } catch {}
    }, TIMEOUT_MS)

    sessions[chatId] = {
      question,
      questionMsg: sentMsg,
      questionMsgId,
      reward: REWARD_XP,
      timer
    }
  }
}