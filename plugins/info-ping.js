import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import db from '../lib/database.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dbFilePath = path.resolve(__dirname, '../database/db.json')
const JAKARTA_TZ = 'Asia/Jakarta'

function clockString(seconds) {
  const sec = Math.max(0, Number(seconds || 0))
  const d = Math.floor(sec / (3600 * 24))
  const h = Math.floor((sec % (3600 * 24)) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)

  const parts = []
  if (d > 0) parts.push(`${d}d`)
  if (h > 0) parts.push(`${h}h`)
  if (m > 0) parts.push(`${m}m`)
  if (s > 0 || parts.length === 0) parts.push(`${s}s`)

  return parts.join(' ')
}

function formatSize(bytes) {
  const n = Number(bytes || 0)
  if (!Number.isFinite(n) || n <= 0) return '0 Bytes'
  const k = 1024
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(n) / Math.log(k)))
  return `${parseFloat((n / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`
}

function formatJakartaDateTime(now = new Date()) {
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
    }).format(now)
    return `${formatted.replace(/\./g, ':')} WIB`
  } catch {
    return `${now.toISOString()} WIB`
  }
}

function measureDbReadMs() {
  const start = performance.now()
  try {
    if (fs.existsSync(dbFilePath)) {
      const raw = fs.readFileSync(dbFilePath, 'utf-8')
      if (raw.trim()) JSON.parse(raw)
    } else if (typeof db?.read === 'function') {
      db.read()
    }
    return { ok: true, ms: (performance.now() - start).toFixed(2) }
  } catch {
    return { ok: false, ms: (performance.now() - start).toFixed(2) }
  }
}

function measureDbWriteMs(conn = null) {
  const start = performance.now()
  try {
    if (typeof db?.write === 'function') {
      db.write(db.data, conn)
    } else {
      fs.mkdirSync(path.dirname(dbFilePath), { recursive: true })
      const tmp = `${dbFilePath}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db?.data || {}, null, 2), 'utf-8')
      fs.renameSync(tmp, dbFilePath)
    }
    return { ok: true, ms: (performance.now() - start).toFixed(2) }
  } catch {
    return { ok: false, ms: (performance.now() - start).toFixed(2) }
  }
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

export default {
  command: ['ping'],
  execute: async (conn, m) => {
    const start = performance.now()
    await safeReact(m, '⚡')

    const readBench = measureDbReadMs()
    const writeBench = measureDbWriteMs(conn)

    const uptimeFormatted = clockString(process.uptime())
    const usedMem = os.totalmem() - os.freemem()
    const totalMem = os.totalmem()
    const responseMs = (performance.now() - start).toFixed(2)

    const readLabel = readBench.ok ? `${readBench.ms} ms` : `err (${readBench.ms} ms)`
    const writeLabel = writeBench.ok ? `${writeBench.ms} ms` : `err (${writeBench.ms} ms)`

    const caption = [
      '⚡ *PONG!*',
      '',
      '*Informasi Performa*',
      `- *Kecepatan Respon:* ${responseMs} ms`,
      `- *DB Read (db.json):* ${readLabel}`,
      `- *DB Write (db.json):* ${writeLabel}`,
      `- *Aktif Selama:* ${uptimeFormatted}`,
      `- *Waktu:* ${formatJakartaDateTime()}`,
      `- *Platform:* ${os.platform()} (${os.arch()})`,
      `- *RAM:* ${formatSize(usedMem)} / ${formatSize(totalMem)}`
    ].join('\n')

    try {
      await conn.sendMessage(m.chat, { text: caption }, { quoted: m })
    } catch {
      await m.reply(caption)
    }
  }
}