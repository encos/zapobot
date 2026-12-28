import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

function extractQuotedCode(m) {
  const q = m?.quoted
  if (!q) return ''
  if (typeof q.text === 'string' && q.text.trim()) return q.text
  const msg = q.message || q
  return (
    msg?.conversation ||
    msg?.extendedTextMessage?.text ||
    msg?.documentMessage?.caption ||
    ''
  )
}

function sanitizePluginFileName(raw = '') {
  const base = path.basename(String(raw || '').trim())
  if (!base || base === '.' || base === '..') return ''
  return base.endsWith('.js') ? base : `${base}.js`
}

export default {
  command: ['sp', 'dp'],
  owner: true,
  execute: async (conn, m, { command, text = '', pluginDir, reloadPlugins }) => {
    const targetDir = path.resolve(pluginDir || config.pluginDir || './plugins')
    fs.mkdirSync(targetDir, { recursive: true })

    if (command === 'sp') {
      const trimmed = String(text || '').trim()
      const firstSpace = trimmed.search(/\s/)
      const rawName = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
      const inlineCode = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1)

      const fileName = sanitizePluginFileName(rawName)
      const quotedCode = extractQuotedCode(m)
      const code = inlineCode || quotedCode

      if (!fileName || !code) {
        return m.reply('Format: .sp namafile.js <kode atau reply kode>')
      }

      const fullPath = path.join(targetDir, fileName)
      fs.writeFileSync(fullPath, code, 'utf-8')

      if (typeof reloadPlugins === 'function') {
        await reloadPlugins()
      }
      return m.reply(`Plugin *${fileName}* disimpan & dimuat ulang.`)
    }

    if (command === 'dp') {
      const fileName = sanitizePluginFileName(text)
      if (!fileName) {
        return m.reply('Format: .dp namafile.js')
      }

      const fullPath = path.join(targetDir, fileName)
      if (!fs.existsSync(fullPath)) {
        return m.reply(`File plugin *${fileName}* tidak ditemukan.`)
      }

      fs.unlinkSync(fullPath)
      if (typeof reloadPlugins === 'function') {
        await reloadPlugins()
      }
      return m.reply(`Plugin *${fileName}* dihapus & dimuat ulang.`)
    }
  }
}