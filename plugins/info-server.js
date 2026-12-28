import os from 'node:os'
import { performance } from 'node:perf_hooks'

function formatDuration(sec = 0) {
  const s = Math.max(0, Math.floor(Number(sec || 0)))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rem = s % 60

  const parts = []
  if (d) parts.push(`${d}h`)
  if (h) parts.push(`${h}j`)
  if (m) parts.push(`${m}m`)
  parts.push(`${rem}d`)
  return parts.join(' ')
}

function formatBytes(bytes = 0) {
  const value = Number(bytes || 0)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
  return `${(value / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

function wrapLine(label, value, maxValueLen = 26) {
  const str = String(value ?? '')
  if (str.length <= maxValueLen) {
    return [`║ ${label.padEnd(8)} : ${str}`]
  }
  const chunks = []
  for (let i = 0; i < str.length; i += maxValueLen) {
    chunks.push(str.slice(i, i + maxValueLen))
  }
  return chunks.map((part, idx) =>
    idx === 0 ? `║ ${label.padEnd(8)} : ${part}` : `║ ${' '.repeat(8)}${part}`
  )
}

export default {
  command: ['server'],
  execute: async (conn, m) => {
    const start = performance.now()
    const msgTimestampSec = Number(m?.messageTimestamp || 0)
    const msgLagMs =
      msgTimestampSec > 0
        ? Math.max(0, Math.round(Date.now() - msgTimestampSec * 1000))
        : null

    const mem = process.memoryUsage()
    const totalMem = os.totalmem()
    const freeMem = os.freemem()
    const usedMem = Math.max(0, totalMem - freeMem)
    const memPercent = totalMem > 0 ? ((usedMem / totalMem) * 100).toFixed(1) : '0.0'

    const cpus = os.cpus() || []
    const cpuModel = cpus[0]?.model?.trim() || 'Unknown CPU'
    const loadAvg = os.loadavg().map((n) => n.toFixed(2)).join(', ')
    const elapsedMs = (performance.now() - start).toFixed(2)

    const border = '═'.repeat(25)
    const rows = [
      ...wrapLine('Speed', `${elapsedMs} ms`),
      ...(msgLagMs !== null ? wrapLine('Msg Lag', `${msgLagMs} ms`) : []),
      ...wrapLine('Node.js', process.version),
      ...wrapLine('OS', `${os.platform()} (${os.arch()})`),
      ...wrapLine('Host', os.hostname()),
      ...wrapLine('Bot Up', formatDuration(process.uptime())),
      ...wrapLine('Host Up', formatDuration(os.uptime())),
      ...wrapLine('Load', loadAvg),
      ...wrapLine('CPU', `${cpus.length} core`),
      ...wrapLine('Model', cpuModel),
      ...wrapLine('RAM Bot', `${formatBytes(mem.rss)} (Heap ${formatBytes(mem.heapUsed)})`),
      ...wrapLine('RAM Sys', `${formatBytes(usedMem)} / ${formatBytes(totalMem)} (${memPercent}%)`)
    ]

    const text = [
      `╔${border}╗`,
      `║      INFO & SERVER PING`,
      `╠${border}╣`,
      ...rows,
      `╚${border}╝`
    ].join('\n')

    return m.reply(text)
  }
}