import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import db from '../lib/database.js'
import { areJidsSameUser } from '../lib/simple.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const absenDbPath = path.resolve(__dirname, '../database/absen.json')
const JAKARTA_TZ = 'Asia/Jakarta'

let absenStoreCache = null

function formatUserTag(jid = '') {
  const clean = String(jid || '').split('@')[0].split(':')[0]
  return clean ? `@${clean}` : 'User'
}

function formatJakartaDateTime(ts = Date.now()) {
  const date = new Date(Number(ts || Date.now()))
  try {
    const formatted = new Intl.DateTimeFormat('id-ID', {
      timeZone: JAKARTA_TZ,
      weekday: 'long',
      day: '2-digit',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(date)
    return `${formatted.replace(/\./g, ':')} WIB`
  } catch {
    return `${date.toISOString()} WIB`
  }
}

function formatJakartaTimeOnly(ts = Date.now()) {
  const date = new Date(Number(ts || Date.now()))
  try {
    const time = new Intl.DateTimeFormat('id-ID', {
      timeZone: JAKARTA_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date)
    return `${time.replace(/\./g, ':')} WIB`
  } catch {
    return 'WIB'
  }
}

function buildCommandHelp(prefix = '.') {
  return [
    'Info cmd lain:',
    `• *${prefix}absen* — catat kehadiran`,
    `• *${prefix}absen list* — lihat daftar hadir`,
    `• *${prefix}cekabsen* — cek detail & mention`,
    `• *${prefix}tagabsen* — tag yang belum absen`,
    `• *${prefix}hapusabsen* — hapus sesi absen`
  ].join('\n')
}

function buildCard(title, rows = [], footer = '') {
  const top = `╭─── ${title} ───`
  const divider = '├────────────────────'
  const bottom = '╰────────────────────'
  const body = rows.map((row) => (row === '---' ? divider : `│ ${row}`))

  if (footer) {
    return [top, ...body, divider, `│ ${footer}`, bottom].join('\n')
  }
  return [top, ...body, bottom].join('\n')
}

function normalizeMentionJid(conn, jid = '') {
  const raw = String(jid || '').trim()
  if (!raw) return ''
  if (typeof conn?.decodeJid === 'function') {
    return conn.decodeJid(raw)
  }
  return raw.replace(/:\d+@/, '@')
}

function isSameParticipant(conn, a, b) {
  const jidA = normalizeMentionJid(conn, a)
  const jidB = normalizeMentionJid(conn, b)
  if (!jidA || !jidB) return false
  if (jidA === jidB) return true
  if (typeof areJidsSameUser === 'function' && areJidsSameUser(jidA, jidB)) return true
  return jidA.split('@')[0] === jidB.split('@')[0]
}

function loadAbsenStore() {
  if (absenStoreCache && typeof absenStoreCache === 'object') {
    return absenStoreCache
  }

  let data = {}
  try {
    if (fs.existsSync(absenDbPath)) {
      const raw = fs.readFileSync(absenDbPath, 'utf-8')
      const parsed = JSON.parse(raw || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed
      }
    }
  } catch (err) {
    console.error('[ABSEN DB LOAD ERR]', err?.message || err)
    data = {}
  }

  const legacyChats = db?.data?.chats
  if (legacyChats && typeof legacyChats === 'object') {
    for (const [chatId, chatObj] of Object.entries(legacyChats)) {
      if (chatObj?.absen && !data[chatId]) {
        data[chatId] = chatObj.absen
      }
    }
  }

  absenStoreCache = data
  return absenStoreCache
}

function saveAbsenStore(store) {
  fs.mkdirSync(path.dirname(absenDbPath), { recursive: true })
  const tmpPath = `${absenDbPath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(store, null, 2)
  fs.writeFileSync(tmpPath, payload, 'utf-8')
  fs.renameSync(tmpPath, absenDbPath)
}

function getChatAbsen(chatId) {
  const store = loadAbsenStore()
  return store[chatId] || null
}

function setChatAbsen(chatId, sessionOrNull) {
  const store = loadAbsenStore()
  if (sessionOrNull) {
    store[chatId] = sessionOrNull
  } else {
    delete store[chatId]
  }
  saveAbsenStore(store)

  if (db?.data?.chats?.[chatId]) {
    db.data.chats[chatId].absen = sessionOrNull
  }
}

async function getGroupParticipantJids(conn, chatId) {
  let meta = conn?.chats?.[chatId]?.metadata
  if (!meta && typeof conn?.groupMetadata === 'function') {
    try {
      meta = await conn.groupMetadata(chatId)
    } catch {
      meta = null
    }
  }

  const participants = Array.isArray(meta?.participants) ? meta.participants : []
  const seen = []
  const result = []

  for (const p of participants) {
    const candidates = [p?.id, p?.jid, p?.phoneNumber, p?.lid]
      .map((j) => normalizeMentionJid(conn, j))
      .filter(Boolean)

    const primary =
      candidates.find((j) => j.endsWith('@s.whatsapp.net')) ||
      candidates[0] ||
      ''

    if (!primary) continue
    if (seen.some((existing) => candidates.some((c) => isSameParticipant(conn, existing, c)))) {
      continue
    }
    seen.push(primary)
    result.push({ primary, aliases: candidates })
  }

  return result
}

function buildSafeMentions(chatId, jids = []) {
  const isLidChat = String(chatId || '').endsWith('@lid')
  return [...new Set(jids.filter(Boolean))].filter(
    (jid) => !isLidChat || !jid.endsWith('@lid')
  )
}

export default {
  command: [
    'mulaiabsen',
    'absen',
    'cekabsen',
    'hapusabsen',
    'tagabsen'
  ],
  group: true,
  execute: async (conn, m, { command, text = '', isAdmin, prefix = '.' }) => {
    const chatId = m.chat
    const senderJid = normalizeMentionJid(conn, m.sender)
    const senderName = String(m.pushName || m.name || '').trim() || formatUserTag(senderJid)

    if (command === 'mulaiabsen') {
      if (!isAdmin && !m.isOwner) {
        return m.reply('Hanya Admin grup atau Owner yang bisa memulai absen.')
      }

      const existing = getChatAbsen(chatId)
      if (existing) {
        return m.reply(
          buildCard(
            'ABSEN AKTIF',
            [
              'Masih ada sesi absen yang berlangsung.',
              `Cek: *${prefix}cekabsen* | *${prefix}absen list*`,
              `Hapus: *${prefix}hapusabsen*`
            ]
          )
        )
      }

      const title = String(text || '').trim() || 'Absensi Grup'
      const now = Date.now()
      const session = {
        title,
        createdBy: senderJid,
        createdAt: now,
        members: []
      }
      setChatAbsen(chatId, session)

      return m.reply(
        `${buildCard(
          'ABSEN DIMULAI',
          [
            `Judul: *${title}*`,
            `Waktu: *${formatJakartaDateTime(now)}*`
          ],
          `Ketik *${prefix}absen* untuk hadir`
        )}\n\n${buildCommandHelp(prefix)}`
      )
    }

    if (command === 'absen') {
      const session = getChatAbsen(chatId)
      if (!session) {
        return m.reply(`Tidak ada sesi absen aktif. Mulai dengan *${prefix}mulaiabsen <judul>*.`)
      }

      const arg = String(text || '').trim().toLowerCase()
      if (arg === 'list' || arg === 'daftar' || arg === 'nama') {
        const members = Array.isArray(session.members) ? session.members : []
        const metaRows = [
          `Judul: *${session.title}*`,
          `Mulai: *${formatJakartaDateTime(session.createdAt)}*`,
          `Total hadir: *${members.length}*`
        ]

        if (!members.length) {
          return m.reply(
            buildCard('DAFTAR ABSEN', metaRows, 'Belum ada peserta yang absen.')
          )
        }

        const lines = members.map((member, idx) => {
          const jid = normalizeMentionJid(conn, member.jid)
          const label = String(member.name || '').trim() || formatUserTag(jid).replace(/^@/, '')
          const jam = member.at ? ` — _${formatJakartaTimeOnly(member.at)}_` : ''
          return `${idx + 1}. ${label}${jam}`
        })

        return m.reply(
          buildCard('DAFTAR ABSEN', [...metaRows, '---', ...lines])
        )
      }

      session.members = Array.isArray(session.members) ? session.members : []
      const exists = session.members.some((item) => isSameParticipant(conn, item.jid, senderJid))
      if (exists) {
        return m.reply(`Kamu sudah tercatat hadir di sesi *${session.title}*.`)
      }

      const now = Date.now()
      session.members.push({
        jid: senderJid,
        name: senderName,
        at: now
      })
      setChatAbsen(chatId, session)

      return m.reply(
        `${buildCard(
          'ABSEN TERCATAT',
          [
            `Nama: *${senderName}*`,
            `Sesi: *${session.title}*`,
            `Waktu: *${formatJakartaDateTime(now)}*`
          ],
          `Total hadir: *${session.members.length}*`
        )}\n\n${buildCommandHelp(prefix)}`
      )
    }

    if (command === 'cekabsen') {
      const session = getChatAbsen(chatId)
      if (!session) {
        return m.reply('Tidak ada sesi absen aktif di grup ini.')
      }

      const members = Array.isArray(session.members) ? session.members : []
      if (!members.length) {
        return m.reply(
          `${buildCard(
            'CEK ABSEN',
            [
              `Judul: *${session.title}*`,
              `Waktu: *${formatJakartaDateTime(session.createdAt)}*`,
              'Belum ada peserta yang absen.'
            ],
            `Ketik *${prefix}absen* untuk hadir`
          )}\n\n${buildCommandHelp(prefix)}`
        )
      }

      const rawMentions = members
        .map((member) => normalizeMentionJid(conn, member.jid))
        .filter(Boolean)
      const mentions = buildSafeMentions(chatId, rawMentions)
      const lines = members.map((member, idx) => {
        const jid = normalizeMentionJid(conn, member.jid)
        const label = member.name || formatUserTag(jid)
        const jam = member.at ? ` [${formatJakartaTimeOnly(member.at)}]` : ''
        return `${idx + 1}. ${label} (${formatUserTag(jid)})${jam}`
      })

      return conn.sendMessage(
        chatId,
        {
          text: `${buildCard(
            'CEK ABSEN',
            [
              `Judul: *${session.title}*`,
              `Waktu: *${formatJakartaDateTime(session.createdAt)}*`,
              '---',
              ...lines
            ],
            `Total hadir: *${members.length}*`
          )}\n\n${buildCommandHelp(prefix)}`,
          mentions
        },
        { quoted: m }
      )
    }

    if (command === 'tagabsen') {
      const session = getChatAbsen(chatId)
      if (!session) {
        return m.reply('Tidak ada sesi absen aktif di grup ini.')
      }

      const members = Array.isArray(session.members) ? session.members : []
      const participants = await getGroupParticipantJids(conn, chatId)
      if (!participants.length) {
        return m.reply('Metadata peserta grup belum tersedia. Coba ulangi beberapa saat lagi.')
      }

      const botId = normalizeMentionJid(
        conn,
        conn?.user?.id || conn?.user?.jid || conn?.getCredentials?.()?.meJid || ''
      )

      const missing = participants.filter((p) => {
        const isBot = botId && p.aliases.some((alias) => isSameParticipant(conn, alias, botId))
        if (isBot) return false
        const alreadyAbsen = members.some((member) =>
          p.aliases.some((alias) => isSameParticipant(conn, alias, member.jid))
        )
        return !alreadyAbsen
      })

      if (!missing.length) {
        return m.reply(`Semua anggota grup sudah absen di sesi *${session.title}*.`)
      }

      const missingJids = missing.map((p) => p.primary)
      const mentions = buildSafeMentions(chatId, missingJids)
      const tags = missingJids.map((jid) => formatUserTag(jid)).join(' ')

      return conn.sendMessage(
        chatId,
        {
          text: buildCard(
            'BELUM ABSEN',
            [
              `Sesi: *${session.title}*`,
              `Waktu: *${formatJakartaDateTime(Date.now())}*`,
              '---',
              tags
            ],
            `Kurang: *${missing.length} orang*`
          ),
          mentions
        },
        { quoted: m }
      )
    }

    if (command === 'hapusabsen' || command === 'absenhapus') {
      if (!isAdmin && !m.isOwner) {
        return m.reply('Hanya Admin grup atau Owner yang bisa menghapus sesi absen.')
      }

      const session = getChatAbsen(chatId)
      if (!session) {
        return m.reply('Tidak ada sesi absen aktif untuk dihapus.')
      }

      setChatAbsen(chatId, null)
      return m.reply(
        buildCard(
          'ABSEN DIHAPUS',
          [
            `Judul: *${session.title}*`,
            `Waktu: *${formatJakartaDateTime(Date.now())}*`
          ]
        )
      )
    }
  }
}