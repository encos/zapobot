import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const execAsync = promisify(exec)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

function stripAnsi(str = '') {
  return String(str).replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
}

export default {
  command: ['$'],
  owner: true,
  execute: async (conn, m, ctx = {}) => {
    const rawText = String(ctx.text ?? '').trim()
    const cmd = rawText.startsWith('$') ? rawText.slice(1).trim() : rawText

    if (!cmd) {
      return m.reply('Masukkan perintah shell. Contoh: .$ ls -la')
    }

    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd: projectRoot,
        timeout: 60000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, FORCE_COLOR: '0' }
      })

      const combined = stripAnsi(`${stdout || ''}${stderr ? `\n[STDERR]\n${stderr}` : ''}`).trim()
      const output = (combined || 'Done (no output)').slice(0, 3500)
      await m.reply(`\`\`\`\n${output}\n\`\`\``)
    } catch (err) {
      const detail = stripAnsi(err?.stderr || err?.stdout || err?.message || String(err))
        .trim()
        .slice(0, 3500)

      await m.reply(`EXEC ERR:\n${detail || 'Unknown error'}`)
    }
  }
}