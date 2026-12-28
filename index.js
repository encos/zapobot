import { spawn } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

let child = null
let stopping = false
let restartTimer = null
let shutdownTimer = null

function resolveChildEnv() {
  const env = { ...process.env }
  const rawPhone = (env.PAIRING_PHONE || env.PAIRING_NUMBER || '').trim()
  const digits = rawPhone.split('@')[0].replace(/\D+/g, '')
  if (digits) {
    env.PAIRING_PHONE = digits
  }
  return env
}

function clearTimers() {
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  if (shutdownTimer) {
    clearTimeout(shutdownTimer)
    shutdownTimer = null
  }
}

function start() {
  if (stopping) return
  const mainPath = path.join(__dirname, 'main.js')

  child = spawn(process.execPath, [mainPath, ...process.argv.slice(2)], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: resolveChildEnv()
  })

  child.on('exit', (code, signal) => {
    child = null
    if (stopping) {
      clearTimers()
      process.exit(code ?? 0)
    }

    console.log(`[INDEX] main.js keluar (code=${code ?? 'null'}, signal=${signal ?? 'none'})`)

    // Jangan auto-restart jika keluar normal (0) atau sinyal terminasi eksplisit
    if (code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') {
      return
    }

    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, 2500)
  })

  child.on('error', (err) => {
    console.error('[INDEX] Gagal menjalankan main.js:', err?.message || err)
  })
}

function shutdown(signal) {
  if (stopping) return
  stopping = true
  clearTimers()

  if (!child || child.killed) {
    process.exit(0)
  }

  console.log(`[INDEX] Menerima ${signal}, menutup main.js dengan bersih...`)
  child.kill(signal)

  // Eskalasi ke SIGKILL jika child tidak menutup diri dalam 8 detik
  shutdownTimer = setTimeout(() => {
    if (child && !child.killed) {
      child.kill('SIGKILL')
    }
    process.exit(0)
  }, 8000)

  if (typeof shutdownTimer.unref === 'function') {
    shutdownTimer.unref()
  }
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

process.on('uncaughtException', (err) => {
  console.error('[INDEX UNCAUGHT]', err?.message || err)
})

process.on('unhandledRejection', (reason) => {
  console.error('[INDEX REJECTION]', reason?.message || reason)
})

start()