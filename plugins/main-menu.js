import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import config from '../config.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const menuImagePath = path.resolve(__dirname, '../menu.jpg')

function formatUptime(sec = process.uptime()) {
  const s = Math.max(0, Math.floor(sec))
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

function categorizePlugin(fileName = '', plugin = {}) {
  const base = String(fileName || '').toLowerCase()
  if (plugin?.owner || base.startsWith('owner-')) return 'OWNER'
  if (plugin?.group || plugin?.admin || base.startsWith('group-')) return 'GROUP'
  if (base.startsWith('sticker-')) return 'STICKER'
    if (base.startsWith('ai-')) return 'AI'
    if (base.startsWith('game-')) return 'GAME'
    if (base.startsWith('search-')) return 'SEARCH'
    if (base.startsWith('info-')) return 'INFO'
    if (base.startsWith('main-')) return 'MAIN'
  if (base.startsWith('dl-') || base.includes('download')) return 'DOWNLOADER'
  return 'GENERAL'
}

function buildMenuText(conn, m, pluginsMap, prefix = '.') {
  const botName = config?.botName || 'ZapoPluginBot'
  const userName = m?.pushName || m?.name || 'User'
  const mode = global.db?.data?.settings?.self ? 'SELF' : 'PUBLIC'
  const uptime = formatUptime(process.uptime())

  const groups = new Map()
  const order = ['INFO', 'MAIN', 'GROUP', 'STICKER', 'DOWNLOADER', 'SEARCH', 'AI','GENERAL', 'OWNER']
  for (const key of order) groups.set(key, [])

  let totalCmds = 0

  if (pluginsMap && typeof pluginsMap.entries === 'function') {
    for (const [file, plugin] of pluginsMap.entries()) {
      if (!plugin?.command || typeof plugin.execute !== 'function') continue
      const cmds = (Array.isArray(plugin.command) ? plugin.command : [plugin.command])
        .map((c) => String(c || '').trim())
        .filter(Boolean)
      if (!cmds.length) continue

      totalCmds += cmds.length
      const cat = categorizePlugin(file, plugin)
      if (!groups.has(cat)) groups.set(cat, [])
      groups.get(cat).push({ file, cmds })
    }
  }

  const lines = [
    `╔════════════════════════╗`,
    `║  ${botName.padEnd(28).slice(0, 28)}`,
    `╠════════════════════════╣`,
    `║ User   : ${userName.slice(0, 19).padEnd(19)}`,
    `║ Prefix : ${prefix.slice(0, 19).padEnd(19)}`,
    `║ Mode   : ${mode.padEnd(19)}`,
    `║ Uptime : ${uptime.slice(0, 19).padEnd(19)}`,
    `║ Fitur  : ${String(totalCmds + ' cmd').padEnd(19)}`,
    `╚════════════════════════╝`,
    ''
  ]

  for (const [category, items] of groups.entries()) {
    if (!items.length) continue
    lines.push(`╔══「 ${category} 」══╗`)
    for (const item of items) {
      const cmdText = item.cmds.map((c) => `║  • ${prefix}${c}`)
      lines.push(...cmdText)
    }
    lines.push(`╚══════════════════════╝`)
    lines.push('')
  }

  return lines.join('\n').trim()
}

export default {
  command: ['menu'],
  execute: async (conn, m, { plugins, prefix = '.' }) => {
    const caption = buildMenuText(conn, m, plugins, prefix)

    if (fs.existsSync(menuImagePath)) {
      try {
        const imageBuffer = fs.readFileSync(menuImagePath)
        return await conn.sendMessage(
          m.chat,
          {
            image: imageBuffer,
            mimetype: 'image/jpeg',
            caption
          },
          { quoted: m }
        )
      } catch (err) {
        console.error('[MENU IMG ERR]', err?.message || err)
      }
    }

    return m.reply(caption)
  }
}