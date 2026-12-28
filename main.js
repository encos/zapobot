import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { WaClient, createStore } from 'zapo-js'
import { createSqliteStore } from '@zapo-js/store-sqlite'
import config from './config.js'
import { loadPlugins, watchPlugins, handleMessage, cacheGroupMetadata } from './handler.js'
import { attach, protoType } from './lib/simple.js'
import db from './lib/database.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

protoType()

const SPAM_WINDOW_MS = 60_000

const noisyPatterns = [
  'auth client credentials ready',
  'socket open start',
  'socket open success',
  'noise session established',
  'keepalive start',
  'wa client connected',
  'received success node',
  'ab props synced',
  'addon parent message secret not found',
  'secretEncryptedMessage addons',
  'enable the `messages` mailbox',
  'socket runtime error event',
  'websocket runtime error',
  'socket runtime closed',
  'scheduling reconnect',
  'reconnectAfterMs',
  'reconnectAttempts'
]

function argsToLogText(args) {
  return args
    .map((item) => {
      if (typeof item === 'string') return item
      try {
        return JSON.stringify(item)
      } catch {
        return String(item)
      }
    })
    .join(' ')
}

function isNoisyLog(args) {
  const text = argsToLogText(args)
  return noisyPatterns.some((pattern) => text.includes(pattern))
}

function isFatalSocketError(args) {
  const text = argsToLogText(args)
  return /\b(401|428|440)\b/.test(text) || text.includes('logged out') || text.includes('conflict')
}

const origLog = console.log.bind(console)
console.log = (...args) => {
  if (isNoisyLog(args)) return
  origLog(...args)
}

const origInfo = console.info.bind(console)
console.info = (...args) => {
  if (isNoisyLog(args)) return
  origInfo(...args)
}

const sessionDir = path.resolve(config.sessionDir || config.authDir || path.join(__dirname, 'session'))
const pluginDir = path.resolve(config.pluginDir || path.join(__dirname, 'plugins'))
const dbFile = path.resolve(config.dbPath || path.join(__dirname, 'database', 'db.json'))

fs.mkdirSync(sessionDir, { recursive: true })
fs.mkdirSync(path.dirname(dbFile), { recursive: true })

function pruneExpiredSpamDb(now = Date.now()) {
  const users = db?.data?.users
  if (!users || typeof users !== 'object') return false

  let changed = false
  for (const [key, record] of Object.entries(users)) {
    if (!record || typeof record !== 'object') continue
    if (!Array.isArray(record.spamTimestamps)) continue

    const filtered = record.spamTimestamps.filter(
      (ts) => typeof ts === 'number' && now - ts < SPAM_WINDOW_MS
    )
    if (filtered.length !== record.spamTimestamps.length) {
      users[key] = { ...record, spamTimestamps: filtered }
      changed = true
    }
  }
  return changed
}

function saveDbSync(conn = null) {
  if (!db) return
  try {
    if (typeof db.saveSync === 'function') {
      db.saveSync(conn)
    } else if (typeof db.write === 'function') {
      db.write(db.data, conn)
    } else if (typeof db.save === 'function') {
      db.save(conn)
    }
  } catch (err) {
    console.error('[DB SAVE ERR]', formatErrorDetail(err))
  }
}

function normalizeIntlPhone(rawInput) {
  const raw = String(rawInput || '').trim()
  if (!raw) return ''
  let digits = raw.split('@')[0].replace(/\D+/g, '')
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (!digits || digits.startsWith('0')) return ''
  if (digits.length < 7 || digits.length > 15) return ''
  return digits
}

const PHONE = normalizeIntlPhone(
  process.env.PAIRING_PHONE ||
    process.env.PAIRING_NUMBER ||
    config.pairingPhone ||
    config.phone ||
    ''
)

function extractGroupCacheFromEvent(event) {
  if (!event || typeof event !== 'object') return
  const candidates = [
    event?.jid,
    event?.groupJid,
    event?.chatJid,
    event?.id,
    event?.key?.remoteJid,
    event?.group?.jid,
    event?.group?.id,
    event?.metadata?.id,
    event?.metadata?.jid
  ]
  const groupJid = candidates.find((v) => typeof v === 'string' && v.endsWith('@g.us'))
  const meta = event?.metadata || event?.group || event?.data || event
  if (groupJid && meta && typeof meta === 'object') {
    cacheGroupMetadata(groupJid, meta)
  }
}

function formatErrorDetail(err) {
  if (!err) return 'unknown'
  const parts = []
  if (err.message) parts.push(`msg=${err.message}`)
  if (err.code) parts.push(`code=${err.code}`)
  if (err.statusCode) parts.push(`status=${err.statusCode}`)
  if (err.cause?.message || err.cause?.code) {
    parts.push(`cause=${err.cause?.code || ''} ${err.cause?.message || ''}`.trim())
  }
  return parts.length > 0 ? parts.join(' | ') : String(err)
}

function buildSqliteBackend(sqliteFile) {
  const baseOpts = { path: sqliteFile }
  if (config.sqliteOptions && typeof config.sqliteOptions === 'object') {
    try {
      return createSqliteStore({ ...config.sqliteOptions, path: sqliteFile })
    } catch {
      return createSqliteStore(baseOpts)
    }
  }
  return createSqliteStore(baseOpts)
}

async function closeStoreSafely(store, sqliteBackend) {
  const targets = [store, sqliteBackend].filter(Boolean)
  for (const target of targets) {
    for (const method of ['close', 'destroy', 'end', 'dispose']) {
      if (typeof target?.[method] === 'function') {
        try {
          await target[method]()
        } catch {}
      }
    }
  }
}

process.on('unhandledRejection', (reason) => {
  if (isNoisyLog([reason])) return
  console.error('[unhandledRejection]', formatErrorDetail(reason))
})

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', formatErrorDetail(err))
})

async function boot() {
  if (pruneExpiredSpamDb()) {
    saveDbSync()
  }

  await loadPlugins(pluginDir)
  watchPlugins(pluginDir)

  const sessionId = config.sessionId || 'bot'
  const sqliteFile = path.join(sessionDir, 'state.sqlite')
  const sqliteBackend = buildSqliteBackend(sqliteFile)
  const store = createStore({
    backends: { sqlite: sqliteBackend },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'none',
      threads: 'none',
      contacts: 'none'
    }
  })

  const silentLogger = {
    trace() {},
    debug() {},
    info() {},
    warn(msg, ...args) {
      if (isNoisyLog([msg, ...args])) return
      if (isFatalSocketError([msg, ...args])) {
        console.warn('[SOCKET WARN]', msg, ...args)
      }
    },
    error(msg, ...args) {
      if (isNoisyLog([msg, ...args])) return
      const combined = [msg, ...args]
      if (isFatalSocketError(combined)) {
        console.error('[SOCKET FATAL]', msg, ...args)
        return
      }
      const text = argsToLogText(combined)
      if (
        text.includes('socket runtime error') ||
        text.includes('socket closed') ||
        text.includes('websocket runtime error')
      ) {
        return
      }
      console.error(msg, ...args)
    }
  }

  const client = new WaClient({
    store,
    sessionId,
    logger: silentLogger
  })

  const ev = new EventEmitter()
  ev.setMaxListeners(50)

  const conn = attach({
    _client: client,
    _store: store,
    _sessionId: sessionId,
    ev,
    chats: {},
    user: {},
    authState: { creds: {} },
    getCredentials: () => client.getCredentials?.(),
    connect: () => client.connect?.(),
    disconnect: () => client.disconnect?.()
  })

  const syncUserFromCreds = () => {
    const creds = client.getCredentials?.() || {}
    conn.authState.creds = creds
    const meJid = creds.meJid || creds.me?.id
    if (meJid) {
      conn.user = {
        ...conn.user,
        id: meJid,
        jid: conn.decodeJid(meJid),
        lid: creds.meLid || creds.me?.lid
      }
    }
  }

  const isRegistered = () => Boolean(client.getCredentials?.()?.meJid)

  let pairingInFlight = false
  let pairingDone = false
  let reconnectTimer = null
  let reconnectPromise = null
  let reconnectAttempt = 0
  let isConnected = false
  let isConnecting = false
  let shuttingDown = false
  let lastCloseAt = 0

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function computeBackoffMs(attempt) {
    const baseDelay = Number(config.reconnectDelayMs) || 3500
    const maxDelay = Number(config.maxReconnectDelayMs) || 60000
    const expDelay = Math.min(maxDelay, baseDelay * 2 ** Math.min(attempt, 5))
    const jitter = Math.floor(Math.random() * 800)
    return expDelay + jitter
  }

  async function runConnect(reason = 'initial') {
    if (shuttingDown || isConnected || isConnecting) return
    if (reconnectPromise) return reconnectPromise

    isConnecting = true
    reconnectPromise = (async () => {
      try {
        await client.connect()
        reconnectAttempt = 0
      } catch (err) {
        if (!isNoisyLog([err])) {
          console.log(`Gagal connect (${reason}):`, formatErrorDetail(err))
        }
        if (isRegistered()) {
          scheduleReconnect(`retry-${reason}`)
        }
      } finally {
        isConnecting = false
        reconnectPromise = null
      }
    })()

    return reconnectPromise
  }

  function scheduleReconnect(reason = 'close') {
    if (shuttingDown || reconnectTimer || reconnectPromise || isConnecting || isConnected) return
    if (!isRegistered()) return

    const now = Date.now()
    if (now - lastCloseAt < 2500 && reason.includes('1006')) return

    const delay = computeBackoffMs(reconnectAttempt)
    reconnectAttempt += 1
    console.log(`Koneksi terputus (${reason}). Reconnect cadangan dalam ${delay}ms (#${reconnectAttempt})...`)

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void runConnect(reason)
    }, delay)
  }

  async function requestPairing() {
    if (!PHONE) {
      console.log('PAIRING_PHONE / config.pairingPhone belum diisi atau tidak valid (contoh: 6285183034194).')
      return
    }
    if (isRegistered() || pairingDone || pairingInFlight || isConnected) return
    pairingInFlight = true

    try {
      const code = await client.auth.requestPairingCode(PHONE)
      const codeText = String(code || '').replace(/[^A-Za-z0-9]/g, '')
      const formattedCode =
        codeText.length === 8 ? `${codeText.slice(0, 4)}-${codeText.slice(4)}` : codeText

      pairingDone = true
      console.log(`KODE PAIRING (${PHONE}): ${formattedCode}`)
      console.log(
        'Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon, lalu masukkan kode ini.'
      )
    } catch (err) {
      console.log('Gagal minta kode pairing:', formatErrorDetail(err))
    } finally {
      pairingInFlight = false
    }
  }

  if (typeof client.on === 'function') {
    client.on('auth_pairing_required', () => void requestPairing())

    client.on('connection', async (e) => {
      const status = e?.status || e?.state || ''
      const statusCode = e?.statusCode ?? e?.code ?? e?.error?.output?.statusCode

      if (status === 'open') {
        isConnected = true
        isConnecting = false
        reconnectAttempt = 0
        pairingDone = true
        clearReconnectTimer()
        syncUserFromCreds()
        global.timestamp = { ...(global.timestamp || {}), connect: Date.now() }
        ev.emit('connection.update', { connection: 'open' })
        console.log(`${config.botName} terhubung ke WhatsApp.`)
        return
      }

      if (status === 'connecting') {
        isConnecting = true
        ev.emit('connection.update', { connection: 'connecting' })
        return
      }

      if (status === 'close') {
        isConnected = false
        isConnecting = false
        saveDbSync(conn)
        ev.emit('connection.update', { connection: 'close', lastDisconnect: e })

        const now = Date.now()
        const isRapidClose = now - lastCloseAt < 2500
        lastCloseAt = now

        if (e?.isLogout || statusCode === 401) {
          clearReconnectTimer()
          console.log('Sesi WhatsApp logout/tidak valid (401). Hentikan auto-reconnect.')
          return
        }

        if (statusCode === 440 || statusCode === 428) {
          console.log(`Terdeteksi konflik/tutup sesi (${statusCode}), menjeda reconnect.`)
          reconnectAttempt = Math.max(reconnectAttempt, 2)
        }

        if (e?.error && !isNoisyLog([e.error]) && statusCode !== 1006) {
          console.error('[CONN CLOSE DETAIL]', formatErrorDetail(e.error))
        }

        if (statusCode === 1006 || isRapidClose) {
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null
              if (!isConnected && !isConnecting && !shuttingDown && isRegistered()) {
                void runConnect(`fallback-code:${statusCode ?? 'unknown'}`)
              }
            }, 8000)
          }
          return
        }

        scheduleReconnect(`code:${statusCode ?? 'unknown'}`)
      }
    })

    for (const grpEvent of ['group', 'group.update', 'group-participants.update', 'groups.upsert']) {
      client.on(grpEvent, (event) => {
        try {
          extractGroupCacheFromEvent(event)
          ev.emit(grpEvent, event)
        } catch (err) {
          console.log('Error cache event grup:', formatErrorDetail(err))
        }
      })
    }

    client.on('message', async (event) => {
      if (conn.isOfflineResuming) return
      try {
        await handleMessage(conn, event)
      } catch (err) {
        console.log('Error handler pesan:', formatErrorDetail(err))
      }
    })
  }

  async function cleanupAndExit(signal, exitCode = 0) {
    if (shuttingDown) return
    shuttingDown = true
    clearReconnectTimer()
    console.log(`Menerima ${signal}, menyimpan DB & menutup koneksi...`)
    saveDbSync(conn)
    try {
      await client.disconnect?.()
    } catch {}
    await closeStoreSafely(store, sqliteBackend)
    process.exit(exitCode)
  }

  process.on('SIGINT', () => void cleanupAndExit('SIGINT', 0))
  process.on('SIGTERM', () => void cleanupAndExit('SIGTERM', 0))

  await runConnect('initial')
  await new Promise((r) => setTimeout(r, config.pairingDelayMs || 2000))

  if (isRegistered()) {
    syncUserFromCreds()
    console.log('Sesi tersimpan ditemukan, lanjut tanpa pairing ulang.')
  } else if (!isConnected) {
    await requestPairing()
  }
}

boot().catch((err) => {
  console.error('Fatal boot error:', formatErrorDetail(err))
  process.exit(1)
})