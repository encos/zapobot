import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import db, { toLidJid } from '../lib/database.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const jsonPath = path.resolve(__dirname, '../json/family100.json')

const GAME_KEY = 'family100'
const TIMEOUT_MS = 120_000
const REWARD_PER_ANSWER = 250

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

function loadQuestions() {
  if (!fs.existsSync(jsonPath)) {
    throw new Error('File json/family100.json tidak ditemukan.')
  }
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('Data json/family100.json kosong atau tidak valid.')
  }
  return parsed.filter(
    (item) => item && item.soal && Array.isArray(item.jawaban) && item.jawaban.length > 0
  )
}

function getSessions(conn) {
  conn._gameSessions = conn._gameSessions || {}
  conn._gameSessions[GAME_KEY] = conn._gameSessions[GAME_KEY] || {}
  return conn._gameSessions[GAME_KEY]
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

function renderBoard(session, showAll = false) {
  const lines = [
    '📺 *FAMILY 100*',
    '',
    `Soal: *${session.question.soal}*`,
    ''
  ]

  session.question.jawaban.forEach((ans, idx) => {
    const solvedBy = session.solved[idx]
    if (solvedBy) {
      lines.push(`${idx + 1}. *${ans}* — ✅ @${solvedBy.split('@')[0]}`)
    } else if (showAll) {
      lines.push(`${idx + 1}. ${ans}`)
    } else {
      lines.push(`${idx + 1}. __________________`)
    }
  })

  if (!showAll) {
    const remaining = session.question.jawaban.length - Object.keys(session.solved).length
    lines.push('')
    lines.push(`Sisa jawaban: *${remaining}/${session.question.jawaban.length}*`)
    lines.push(`Hadiah: *+${REWARD_PER_ANSWER} XP* / jawaban`)
    lines.push('Ketik jawaban langsung di chat atau *nyerah* untuk menyerah.')
  }

  return lines.join('\n')
}

export default {
  command: ['family100'],

  before: async (conn, m) => {
    if (!m || m.fromMe || !m.chat) return
    const sessions = getSessions(conn)
    const session = sessions[m.chat]
    if (!session) return

    const body = String(m.body || m.text || '').trim()
    if (!body) return

    const lower = normalizeText(body)

    if (['nyerah', 'menyerah', 'surrender'].includes(lower)) {
      clearTimeout(session.timer)
      delete sessions[m.chat]
      await safeReact(m, '🏳️')
      const mentions = Object.values(session.solved).filter(Boolean)
      await conn.sendMessage(
        m.chat,
        {
          text: `${renderBoard(session, true)}\n\n🏳️ Sesi dihentikan karena menyerah.`,
          mentions
        },
        { quoted: m }
      )
      return
    }

    const answers = session.question.jawaban
    let matchedIdx = -1
    let isAlmost = false

    for (let i = 0; i < answers.length; i++) {
      if (session.solved[i]) continue
      const target = normalizeText(answers[i])
      if (lower === target) {
        matchedIdx = i
        break
      }
      if (similarityScore(lower, target) >= 0.78) {
        isAlmost = true
      }
    }

    if (matchedIdx !== -1) {
      session.solved[matchedIdx] = m.sender
      awardXp(conn, m.sender, REWARD_PER_ANSWER)
      await safeReact(m, '✅')

      const totalSolved = Object.keys(session.solved).length
      const isFinished = totalSolved >= answers.length
      const mentions = Object.values(session.solved).filter(Boolean)

      if (isFinished) {
        clearTimeout(session.timer)
        delete sessions[m.chat]
        await conn.sendMessage(
          m.chat,
          {
            text: `${renderBoard(session, true)}\n\n🎉 *SEMUA JAWABAN TERTEBAK!* Permainan selesai.`,
            mentions
          },
          { quoted: m }
        )
      } else {
        await conn.sendMessage(
          m.chat,
          {
            text: `${renderBoard(session, false)}\n\n+${REWARD_PER_ANSWER} XP untuk @${m.sender.split('@')[0]}`,
            mentions
          },
          { quoted: m }
        )
      }
      return
    }

    if (isAlmost) {
      await safeReact(m, '🤏')
    }
  },

  execute: async (conn, m, ctx = {}) => {
    const command = String(ctx.command || '').toLowerCase()
    const sessions = getSessions(conn)
    const chatId = m.chat

    if (command === 'nyerahf100') {
      const session = sessions[chatId]
      if (!session) return m.reply('Tidak ada sesi *Family 100* yang aktif di chat ini.')
      clearTimeout(session.timer)
      delete sessions[chatId]
      const mentions = Object.values(session.solved).filter(Boolean)
      return conn.sendMessage(
        chatId,
        {
          text: `${renderBoard(session, true)}\n\n🏳️ Sesi dihentikan.`,
          mentions
        },
        { quoted: m }
      )
    }

    if (sessions[chatId]) {
      const mentions = Object.values(sessions[chatId].solved).filter(Boolean)
      return conn.sendMessage(
        chatId,
        {
          text: `Masih ada sesi *Family 100* yang berjalan!\n\n${renderBoard(sessions[chatId], false)}`,
          mentions
        },
        { quoted: sessions[chatId].questionMsg || m }
      )
    }

    let questions
    try {
      questions = loadQuestions()
    } catch (err) {
      return m.reply(err.message)
    }

    await safeReact(m, '📺')

    conn._gameRecentIds = conn._gameRecentIds || {}
    const recentIds = conn._gameRecentIds[GAME_KEY] || []
    const pool = questions.filter((q) => !recentIds.includes(String(q.index ?? q.soal)))
    const candidates = pool.length > 0 ? pool : questions
    const question = candidates[Math.floor(Math.random() * candidates.length)]

    const qKey = String(question.index ?? question.soal)
    conn._gameRecentIds[GAME_KEY] = [...recentIds.slice(-14), qKey]

    const session = {
      question,
      solved: {},
      questionMsg: null,
      timer: null
    }

    const caption = `${renderBoard(session, false)}\nWaktu: *${Math.floor(TIMEOUT_MS / 1000)} detik*`
    const sentMsg = await conn.sendMessage(chatId, { text: caption }, { quoted: m })
    session.questionMsg = sentMsg

    session.timer = setTimeout(async () => {
      if (!sessions[chatId]) return
      delete sessions[chatId]
      const mentions = Object.values(session.solved).filter(Boolean)
      try {
        await conn.sendMessage(
          chatId,
          {
            text: `⏰ *Waktu habis!*\n\n${renderBoard(session, true)}`,
            mentions
          },
          { quoted: sentMsg || m }
        )
      } catch {}
    }, TIMEOUT_MS)

    sessions[chatId] = session
  }
}