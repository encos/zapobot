import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dbDir = path.resolve(__dirname, '../database')
const dbPath = path.join(dbDir, 'db.json')
const lidMapPath = path.join(dbDir, 'lid-map.json')

const lidIndex = new Map() // alias (digits or jid) -> full <digits>@lid
let lidMapDirty = false

function digitsOnly(jid = '') {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D+/g, '')
}

function stripDevice(jid = '') {
  return String(jid || '').trim().replace(/:\d+@/, '@')
}

function loadLidMapFromDisk() {
  try {
    if (!fs.existsSync(lidMapPath)) return
    const raw = fs.readFileSync(lidMapPath, 'utf-8')
    const parsed = JSON.parse(raw || '{}')
    if (!parsed || typeof parsed !== 'object') return
    for (const [alias, lid] of Object.entries(parsed)) {
      const lidDigits = digitsOnly(lid)
      if (!lidDigits) continue
      const fullLid = `${lidDigits}@lid`
      lidIndex.set(fullLid, fullLid)
      lidIndex.set(lidDigits, fullLid)
      const cleanAlias = stripDevice(alias)
      if (cleanAlias) lidIndex.set(cleanAlias, fullLid)
      const aliasDigits = digitsOnly(cleanAlias)
      if (aliasDigits) lidIndex.set(aliasDigits, fullLid)
    }
  } catch (err) {
    console.error('[LID MAP LOAD ERR]', err?.message || err)
  }
}

function flushLidMapToDisk() {
  if (!lidMapDirty) return
  try {
    fs.mkdirSync(dbDir, { recursive: true })
    const obj = {}
    for (const [k, v] of lidIndex.entries()) {
      if (k !== v) obj[k] = v
    }
    const tmp = `${lidMapPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf-8')
    fs.renameSync(tmp, lidMapPath)
    lidMapDirty = false
  } catch (err) {
    console.error('[LID MAP SAVE ERR]', err?.message || err)
  }
}

export function registerLidMapping(lidJid = '', ...aliases) {
  const lidDigits = digitsOnly(lidJid)
  if (!lidDigits) return ''

  const fullLid = `${lidDigits}@lid`
  if (lidIndex.get(fullLid) !== fullLid) {
    lidIndex.set(fullLid, fullLid)
    lidIndex.set(lidDigits, fullLid)
    lidMapDirty = true
  }

  for (const alias of aliases) {
    const clean = stripDevice(alias)
    if (!clean) continue
    const d = digitsOnly(clean)
    if (clean !== fullLid && lidIndex.get(clean) !== fullLid) {
      lidIndex.set(clean, fullLid)
      lidMapDirty = true
    }
    if (d && d !== lidDigits && lidIndex.get(d) !== fullLid) {
      lidIndex.set(d, fullLid)
      lidMapDirty = true
    }
  }

  flushLidMapToDisk()
  return fullLid
}

export function syncLidIndexFromMetadata(metadata) {
  const participants = Array.isArray(metadata?.participants) ? metadata.participants : []
  let updated = false

  for (const p of participants) {
    const rawId = stripDevice(p?.id || '')
    const rawLid = stripDevice(p?.lid || (rawId.endsWith('@lid') ? rawId : ''))
    if (!rawLid || !rawLid.endsWith('@lid')) continue

    const lidDigits = digitsOnly(rawLid)
    if (!lidDigits) continue
    const fullLid = `${lidDigits}@lid`

    lidIndex.set(fullLid, fullLid)
    lidIndex.set(lidDigits, fullLid)

    for (const alias of [p?.id, p?.jid, p?.phoneNumber, p?.pn]) {
      const clean = stripDevice(alias)
      if (!clean || clean === fullLid) continue
      lidIndex.set(clean, fullLid)
      const d = digitsOnly(clean)
      if (d) lidIndex.set(d, fullLid)
      updated = true
    }
  }

  if (updated) {
    lidMapDirty = true
    flushLidMapToDisk()
  }
}

export function toLidJid(jid = '', conn = null) {
  const clean = stripDevice(jid)
  if (!clean) return ''

  if (clean.endsWith('@lid')) {
    const d = digitsOnly(clean)
    return d ? `${d}@lid` : clean
  }

  if (conn && typeof conn.chats === 'object') {
    for (const chat of Object.values(conn.chats)) {
      if (chat?.metadata) syncLidIndexFromMetadata(chat.metadata)
    }
  }

  if (lidIndex.has(clean)) return lidIndex.get(clean)
  const d = digitsOnly(clean)
  if (d && lidIndex.has(d)) return lidIndex.get(d)

  // Jangan ubah nomor telepon menjadi @lid palsu jika belum ada mapping asli
  return clean
}

function mergeUserRecords(target = {}, source = {}) {
  const out = { ...target }
  for (const [k, v] of Object.entries(source || {})) {
    if (k === 'name') {
      if (!out.name || out.name === 'User') {
        if (v && v !== 'User') out.name = v
      }
      continue
    }
    if (k === 'spamTimestamps') {
      const a = Array.isArray(out.spamTimestamps) ? out.spamTimestamps : []
      const b = Array.isArray(v) ? v : []
      out.spamTimestamps = [...new Set([...a, ...b])]
        .filter((n) => typeof n === 'number')
        .sort((x, y) => x - y)
        .slice(-20)
      continue
    }
    if (k === 'spamWarnedAt') {
      out.spamWarnedAt = Math.max(
        typeof out.spamWarnedAt === 'number' ? out.spamWarnedAt : 0,
        typeof v === 'number' ? v : 0
      )
      continue
    }
    if (typeof v === 'number' && typeof out[k] === 'number') {
      out[k] = Math.max(out[k], v)
    } else if (out[k] === undefined || out[k] === null) {
      out[k] = v
    }
  }
  return out
}

export function normalizeUsersToLid(users = {}, conn = null) {
  const normalized = {}

  for (const [key, record] of Object.entries(users || {})) {
    const cleanKey = stripDevice(key)
    if (!cleanKey) continue

    if (cleanKey.endsWith('@lid')) {
      registerLidMapping(cleanKey, record?.jid, record?.phoneNumber, record?.lid)
    }

    const resolved = toLidJid(record?.lid || cleanKey, conn) || cleanKey
    normalized[resolved] = mergeUserRecords(normalized[resolved], record)
  }

  return normalized
}

function createDefaultDb() {
  return {
    users: {},
    chats: {},
    settings: {
      self: false,
      autoread: false
    }
  }
}

class JsonDatabase {
  constructor(filePath) {
    this.filePath = filePath
    this.data = createDefaultDb()
  }

  read() {
    loadLidMapFromDisk()
    try {
      if (!fs.existsSync(this.filePath)) {
        this.data = createDefaultDb()
        return this.data
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      if (!raw.trim()) {
        this.data = createDefaultDb()
        return this.data
      }
      const parsed = JSON.parse(raw)
      const base = createDefaultDb()

      this.data = {
        ...base,
        ...(parsed && typeof parsed === 'object' ? parsed : {}),
        users: normalizeUsersToLid(parsed?.users || {}),
        chats: parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
        settings: {
          ...base.settings,
          ...(parsed?.settings || {})
        }
      }
    } catch (err) {
      console.error('[DB READ ERR]', err?.message || err)
      // Pertahankan data di memori jika file korup agar tidak menimpa saat write
    }
    return this.data
  }

  write(data = this.data, conn = null) {
    const source = data && typeof data === 'object' ? data : this.data
    const base = createDefaultDb()

    const normalizedData = {
      ...base,
      ...source,
      users: normalizeUsersToLid(source?.users || {}, conn),
      chats: source?.chats && typeof source.chats === 'object' ? source.chats : {},
      settings: {
        ...base.settings,
        ...(source?.settings || {})
      }
    }

    this.data = normalizedData
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(normalizedData, null, 2), 'utf-8')
    fs.renameSync(tmpPath, this.filePath)
    flushLidMapToDisk()
    return this.data
  }
}

const db = new JsonDatabase(dbPath)
db.read()

export default db