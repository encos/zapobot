import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import config from '../config.js'

const execFileAsync = promisify(execFile)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')

const MAX_SEND_BYTES = 64 * 1024 * 1024

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

function formatBytes(bytes = 0) {
  const n = Number(bytes || 0)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return `${(n / 1024 ** idx).toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`
}

function removeFileQuietly(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  } catch {}
}

async function createZipArchive(outFile) {
  const excludes = [
    'node_modules/*',
    'node_modules/**',
    'backups/*',
    'backups/**',
    'tmp/*',
    'tmp/**',
    '.git/*',
    '.git/**',
    '*.zip',
    '*.tar.gz',
    '.npm/*',
    '.npm/**',
    '.cache',
    'yt-dlp',
    'package-lock.json'
  ]

  try {
    await execFileAsync(
      'zip',
      ['-r', '-q', outFile, '.', '-x', ...excludes],
      { cwd: projectRoot, timeout: 180000, maxBuffer: 10 * 1024 * 1024 }
    )
    return 'zip'
  } catch (zipErr) {
    // Fallback ke python3 zipfile jika binary `zip` tidak tersedia di container
    const pyScript = [
      'import os, sys, zipfile, fnmatch',
      'root, out_zip = sys.argv[1], sys.argv[2]',
      'skip_dirs = {"node_modules", "session", "sessions", "backups", "tmp", ".git", ".npm", ".cache"}',
      'skip_pats = ["*.zip", "*.tar.gz", "package-lock.json"]',
      'with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
      '    for base, dirs, files in os.walk(root):',
      '        dirs[:] = [d for d in dirs if d not in skip_dirs]',
      '        for fn in files:',
      '            if fn == "yt-dlp" and os.path.abspath(os.path.join(base, fn)) == os.path.abspath(os.path.join(root, "yt-dlp")): continue',
      '            if any(fnmatch.fnmatch(fn, p) for p in skip_pats): continue',
      '            full = os.path.join(base, fn)',
      '            if os.path.abspath(full) == os.path.abspath(out_zip): continue',
      '            arc = os.path.relpath(full, root)',
      '            zf.write(full, arc)'
    ].join('\n')

    try {
      await execFileAsync('python3', ['-c', pyScript, projectRoot, outFile], {
        timeout: 180000,
        maxBuffer: 10 * 1024 * 1024
      })
      return 'python3-zipfile'
    } catch (pyErr) {
      throw new Error(
        `Gagal membuat arsip ZIP (zip: ${zipErr?.message || zipErr}; python3: ${pyErr?.message || pyErr})`
      )
    }
  }
}

function pruneOldBackups(backupDir, keep = 5) {
  try {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => /backup-.*\.zip$/i.test(f))
      .map((f) => {
        const full = path.join(backupDir, f)
        return { full, mtimeMs: fs.statSync(full).mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const old of files.slice(keep)) {
      removeFileQuietly(old.full)
    }
  } catch {}
}

export default {
  command: ['backupsc'],
  owner: true,
  execute: async (conn, m) => {
    const backupDir = path.resolve(config?.backupDir || path.join(projectRoot, 'backups'))
    fs.mkdirSync(backupDir, { recursive: true })

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const botSlug = String(config?.botName || 'wa-bot-zapo')
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
    const fileName = `${botSlug}-backup-${stamp}.zip`
    const outFile = path.join(backupDir, fileName)

    await safeReact(m, '⏳')
    await m.reply('Menyiapkan backup source code (.zip)...')

    try {
      const engine = await createZipArchive(outFile)
      const stat = fs.statSync(outFile)
      if (!stat.size) {
        throw new Error('File ZIP hasil backup kosong.')
      }

      if (stat.size > MAX_SEND_BYTES) {
        removeFileQuietly(outFile)
        await safeReact(m, '❌')
        return m.reply(
          `Backup gagal dikirim karena terlalu besar (${formatBytes(stat.size)} > 64 MB). File sementara sudah dihapus.`
        )
      }

      const buffer = fs.readFileSync(outFile)
      await conn.sendMessage(
        m.chat,
        {
          document: buffer,
          mimetype: 'application/zip',
          fileName,
          caption:
            `Backup ZIP selesai (${engine})\n` +
            `File: ${fileName}\n` +
            `Ukuran: ${formatBytes(stat.size)}`
        },
        { quoted: m }
      )

      // Hapus file ZIP sementara setelah sukses terkirim
      removeFileQuietly(outFile)
      pruneOldBackups(backupDir, 5)
      await safeReact(m, '✅')
    } catch (err) {
      removeFileQuietly(outFile)
      await safeReact(m, '❌')
      console.error('[BACKUP ZIP ERR]', err)
      await m.reply(`Gagal membuat backup ZIP: ${err?.message || err}`)
    }
  }
}