import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import config from './config.js'
import db, { syncLidIndexFromMetadata, toLidJid } from './lib/database.js'
import { smsg, areJidsSameUser } from './lib/simple.js'
import { printLog } from './lib/print.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const defaultPluginDir = path.join(__dirname, 'plugins')

export const plugins = new Map()
const groupCache = new Map()

// === ANTISPAM PER USER (3 command / 60 detik, tersimpan di db.data.users) ===
const SPAM_LIMIT = 3
const SPAM_WINDOW_MS = 60_000
const SPAM_WARN_COOLDOWN_MS = 15_000

let activePluginDir = path.resolve(config.pluginDir || defaultPluginDir)
let pluginWatcher = null
let watchDebounce = null

function checkAndRecordUserSpamDb(userKey, now = Date.now()) {
  if (!userKey || !db?.data?.users) {
    return { blocked: false, retryAfterSec: 0, shouldWarn: false, changed: false }
  }

  const prev = db.data.users[userKey] || {}
  const rawTimestamps = Array.isArray(prev.spamTimestamps) ? prev.spamTimestamps : []
  const validTimestamps = rawTimestamps.filter(
    (ts) => typeof ts === 'number' && now - ts < SPAM_WINDOW_MS
  )
  const prevWarnedAt = typeof prev.spamWarnedAt === 'number' ? prev.spamWarnedAt : 0

  if (validTimestamps.length >= SPAM_LIMIT) {
    const oldest = validTimestamps[0]
    const retryAfterMs = Math.max(1000, SPAM_WINDOW_MS - (now - oldest))
    const shouldWarn = now - prevWarnedAt >= SPAM_WARN_COOLDOWN_MS
    const nextWarnedAt = shouldWarn ? now : prevWarnedAt

    const timestampsChanged =
      validTimestamps.length !== rawTimestamps.length ||
      validTimestamps.some((v, i) => v !== rawTimestamps[i])

    db.data.users[userKey] = {
      ...prev,
      spamTimestamps: validTimestamps,
      spamWarnedAt: nextWarnedAt
    }

    return {
      blocked: true,
      retryAfterSec: Math.ceil(retryAfterMs / 1000),
      shouldWarn,
      changed: timestampsChanged || shouldWarn
    }
  }

  validTimestamps.push(now)
  db.data.users[userKey] = {
    ...prev,
    spamTimestamps: validTimestamps,
    spamWarnedAt: prevWarnedAt
  }

  return { blocked: false, retryAfterSec: 0, shouldWarn: false, changed: true }
}

function flushDb(conn = null) {
  if (!db) return
  try {
    if (typeof db.scheduleSave === 'function') {
      db.scheduleSave(conn, 250)
    } else if (typeof db.save === 'function') {
      db.save(conn)
    } else if (typeof db.write === 'function') {
      db.write(db.data, conn)
    }
  } catch (err) {
    console.error('[DB FLUSH ERR]', err?.message || err)
  }
}

export function cacheGroupMetadata(jid, meta) {
  if (!jid || !meta || typeof meta !== 'object') return
  const normJid = String(jid).trim()
  if (!normJid.endsWith('@g.us')) return
  const prev = groupCache.get(normJid) || {}
  const merged = {
    ...prev,
    ...meta,
    participants: Array.isArray(meta.participants) ? meta.participants : prev.participants || [],
    _cachedAt: Date.now()
  }
  groupCache.set(normJid, merged)
  syncLidIndexFromMetadata(merged)
}

export async function loadPlugins(pluginDir = activePluginDir) {
  activePluginDir = path.resolve(pluginDir || defaultPluginDir)
  plugins.clear()

  if (!fs.existsSync(activePluginDir)) {
    fs.mkdirSync(activePluginDir, { recursive: true })
    return plugins
  }

  const entries = fs.readdirSync(activePluginDir, { withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort()

  for (const file of files) {
    const fullPath = path.join(activePluginDir, file)
    try {
      const href = `${pathToFileURL(fullPath).href}?t=${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const mod = await import(href)
      const plugin = mod?.default ?? mod

      const hasBefore = typeof plugin?.before === 'function'
      const hasCommand = Boolean(plugin?.command)
      const hasExecute = typeof plugin?.execute === 'function'

      if (plugin && (hasBefore || (hasCommand && hasExecute))) {
        plugins.set(file, plugin)
      } else {
        console.warn(`[PLUGIN SKIP ${file}] Harus export default { command, execute } atau before().`)
      }
    } catch (err) {
      console.error(`[PLUGIN LOAD ERR ${file}]`, err?.stack || err?.message || err)
    }
  }

  console.log(`[PLUGINS] ${plugins.size}/${files.length} plugin aktif (${activePluginDir})`)
  return plugins
}

export function watchPlugins(pluginDir = activePluginDir) {
  const targetDir = path.resolve(pluginDir || defaultPluginDir)
  activePluginDir = targetDir

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true })
  }

  if (pluginWatcher) {
    try {
      pluginWatcher.close()
    } catch {}
    pluginWatcher = null
  }

  pluginWatcher = fs.watch(targetDir, () => {
    clearTimeout(watchDebounce)
    watchDebounce = setTimeout(() => {
      loadPlugins(targetDir).catch((err) => {
        console.error('[PLUGIN WATCH ERR]', err?.message || err)
      })
    }, 250)
  })
}

function ensureDbState(conn, m) {
  if (!db?.data) return
  if (!db.data.users) db.data.users = {}
  if (!db.data.chats) db.data.chats = {}
  if (!db.data.settings) db.data.settings = { self: false, autoread: false }

  const userKey = toLidJid(m.sender, conn) || m.sender
  if (userKey) {
    const prev = db.data.users[userKey] || {}
    db.data.users[userKey] = {
      ...prev,
      name: m.name || m.pushName || prev.name || 'User',
      exp: typeof prev.exp === 'number' ? prev.exp : 0,
      spamTimestamps: Array.isArray(prev.spamTimestamps) ? prev.spamTimestamps : [],
      spamWarnedAt: typeof prev.spamWarnedAt === 'number' ? prev.spamWarnedAt : 0
    }
  }
  if (m.isGroup && m.chat && !db.data.chats[m.chat]) {
    db.data.chats[m.chat] = { absen: null }
  }
}

async function resolveGroupRoles(conn, m) {
  let isAdmin = Boolean(m.isOwner)
  let isBotAdmin = false
  if (!m.isGroup || !m.chat) return { isAdmin, isBotAdmin }

  let meta = groupCache.get(m.chat) || conn.chats?.[m.chat]?.metadata
  if (!meta && typeof conn.groupMetadata === 'function') {
    try {
      meta = await conn.groupMetadata(m.chat)
      if (meta) cacheGroupMetadata(m.chat, meta)
    } catch {}
  } else if (meta) {
    syncLidIndexFromMetadata(meta)
  }

  const participants = Array.isArray(meta?.participants) ? meta.participants : []
  const botId = conn.user?.id || conn.user?.jid || conn.getCredentials?.()?.meJid || ''

  for (const p of participants) {
    const pId = p?.id || p?.jid || ''
    const pLid = p?.lid || ''
    const adminFlag = Boolean(p?.isAdmin || p?.isSuperAdmin || p?.admin)
    if (adminFlag && (areJidsSameUser(pId, m.sender) || (pLid && areJidsSameUser(pLid, m.sender)))) {
      isAdmin = true
    }
    if (adminFlag && botId && (areJidsSameUser(pId, botId) || (pLid && areJidsSameUser(pLid, botId)))) {
      isBotAdmin = true
    }
  }

  return { isAdmin, isBotAdmin }
}

function extractRawMessages(event) {
  if (!event || typeof event !== 'object') return []
  if (Array.isArray(event.messages)) return event.messages
  if (event.message || event.key) return [event]
  return []
}

export async function handleMessage(conn, event) {
  const list = extractRawMessages(event)
  let touched = false

  for (const rawMsg of list) {
    if (!rawMsg || typeof rawMsg !== 'object') continue

    const m = smsg(conn, rawMsg)
    if (!m || !m.chat || m.chat === 'status@broadcast') continue

    m.body = String(m.text || '').trim()
    const ownerList = (config.owners || []).map((o) => conn.decodeJid(String(o)))
    m.isOwner = Boolean(m.fromMe) || ownerList.some((o) => areJidsSameUser(o, m.sender))

    ensureDbState(conn, m)
    touched = true
    if (db?.data?.settings?.self && !m.isOwner) continue

    const ctxBase = {
      plugins,
      pluginDir: activePluginDir,
      reloadPlugins: () => loadPlugins(activePluginDir)
    }

    for (const [file, plugin] of plugins.entries()) {
      if (typeof plugin?.before === 'function') {
        try {
          await plugin.before(conn, m, ctxBase)
        } catch (err) {
          console.error(`[BEFORE ERR ${file}]`, err?.message || err)
        }
      }
    }

    const prefixMatch = m.body.match(config.prefix)
    if (!prefixMatch) {
      printLog(m)
      continue
    }

    const prefix = prefixMatch[0]
    const rest = m.body.slice(prefix.length).trim()
    const [rawCmd, ...args] = rest ? rest.split(/\s+/) : ['']
    const command = String(rawCmd || '').toLowerCase()
    const text = args.join(' ')
    if (!command) continue

    let matched = null
    for (const plugin of plugins.values()) {
      if (!plugin?.command || typeof plugin.execute !== 'function') continue
      const cmds = Array.isArray(plugin.command) ? plugin.command : [plugin.command]
      if (cmds.map((c) => String(c).toLowerCase()).includes(command)) {
        matched = plugin
        break
      }
    }

    if (!matched) continue

    printLog(m, command)

    // Cek antispam per user (owner & pesan bot sendiri dilewati)
    if (!m.isOwner && !m.fromMe) {
      const userKey = toLidJid(m.sender, conn) || m.sender
      const spam = checkAndRecordUserSpamDb(userKey)
      if (spam.changed) touched = true
      if (spam.blocked) {
        if (spam.shouldWarn) {
          await m.reply(
            `Terlalu banyak command. Maksimal ${SPAM_LIMIT} command per menit, coba lagi dalam ${spam.retryAfterSec} detik.`
          )
        }
        continue
      }
    }

    if (matched.owner && !m.isOwner) {
      await m.reply('Perintah ini khusus Owner.')
      continue
    }
    if (matched.group && !m.isGroup) {
      await m.reply('Perintah ini hanya bisa digunakan di grup.')
      continue
    }

    const { isAdmin, isBotAdmin } = await resolveGroupRoles(conn, m)
    if (matched.admin && !isAdmin) {
      await m.reply('Perintah ini khusus Admin grup.')
      continue
    }
    if (matched.botAdmin && !isBotAdmin) {
      await m.reply('Jadikan bot sebagai Admin grup terlebih dahulu.')
      continue
    }

    try {
      await matched.execute(conn, m, {
        ...ctxBase,
        command,
        text,
        args,
        prefix,
        isAdmin,
        isBotAdmin
      })
    } catch (err) {
      console.error(`[PLUGIN ERR ${command}]`, err?.stack || err?.message || err)
      await m.reply(`Terjadi kesalahan: ${err?.message || err}`)
    }
  }

  if (touched) {
    flushDb(conn)
  }
}