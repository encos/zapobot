import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const IG_URL_REGEX =
  /https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:p|reel|reels|tv|stories)\/[^\s]+/i

const TMP_ROOT = path.join(process.cwd(), 'tmp', 'ig')
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'
const MAX_MEDIA_BYTES = 50 * 1024 * 1024
const MAX_CONCURRENT_JOBS = Number(process.env.IG_MAX_CONCURRENCY || 1)
const FFMPEG_THREADS = String(process.env.IG_FFMPEG_THREADS || 2)

// Semaphore sederhana agar yt-dlp + ffmpeg tidak menumpuk di CPU
let activeJobs = 0
const waitQueue = []

function acquireSlot() {
  if (activeJobs < MAX_CONCURRENT_JOBS) {
    activeJobs += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => waitQueue.push(resolve))
}

function releaseSlot() {
  activeJobs = Math.max(0, activeJobs - 1)
  const next = waitQueue.shift()
  if (next) {
    activeJobs += 1
    next()
  }
}

function resolveYtDlpBinary() {
  const localBin = path.resolve(process.cwd(), 'yt-dlp')
  if (fs.existsSync(localBin) && fs.statSync(localBin).isFile()) {
    return localBin
  }
  return 'yt-dlp'
}

function extractUrlFromText(input = '') {
  const match = String(input || '').match(/https?:\/\/[^\s]+/i)
  return match ? match[0].trim() : ''
}

function isVideoFile(filePath = '') {
  return /\.(mp4|mov|mkv|webm|m4v|3gp)$/i.test(filePath)
}

function isImageFile(filePath = '') {
  return /\.(jpe?g|png|webp|gif|heic|avif)$/i.test(filePath)
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

async function replyText(m, str) {
  try {
    return await m.reply(str)
  } catch {
    return m.reply({ type: 'text', text: str })
  }
}

function collectDownloadedFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return []
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  const results = []

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectDownloadedFiles(fullPath))
    } else if (entry.isFile()) {
      if (/\.(part|ytdl|temp|json|txt)$/i.test(entry.name)) continue
      if (fs.statSync(fullPath).size > 0) {
        results.push(fullPath)
      }
    }
  }

  return results.sort((a, b) => a.localeCompare(b))
}

async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE,
      [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,pix_fmt',
        '-of', 'json',
        filePath
      ],
      { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }
    )
    const parsed = JSON.parse(stdout || '{}')
    const streams = Array.isArray(parsed.streams) ? parsed.streams : []
    const video = streams.find((s) => s.codec_type === 'video')
    const audio = streams.find((s) => s.codec_type === 'audio')
    return { video, audio }
  } catch {
    return { video: null, audio: null }
  }
}

async function prepareVideoForWhatsApp(inputPath, outDir, index) {
  const size = fs.statSync(inputPath).size
  const { video, audio } = await probeMedia(inputPath)

  const isAlreadyWaCompatible =
    video?.codec_name === 'h264' &&
    video?.pix_fmt === 'yuv420p' &&
    (!audio || audio?.codec_name === 'aac') &&
    size <= MAX_MEDIA_BYTES

  // Hemat CPU: kirim langsung jika sudah H.264 + yuv420p (+ AAC)
  if (isAlreadyWaCompatible) {
    return inputPath
  }

  const outPath = path.join(outDir, `fixed-${index}.mp4`)
  const canStreamCopyVideo = video?.codec_name === 'h264' && video?.pix_fmt === 'yuv420p'

  const args = [
    '-y',
    '-threads', FFMPEG_THREADS,
    '-i', inputPath,
    ...(canStreamCopyVideo
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p']),
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outPath
  ]

  await execFileAsync(FFMPEG, args, {
    timeout: 120000,
    maxBuffer: 10 * 1024 * 1024
  })

  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    throw new Error('Hasil konversi ffmpeg kosong.')
  }
  return outPath
}

async function runYtDlpDownload(url, outDir) {
  const bin = resolveYtDlpBinary()
  const outTemplate = path.join(outDir, 'media-%(autonumber)02d.%(ext)s')

  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-part',
    '--newline',
    '--max-filesize', '50M',
    '-f', 'best[ext=mp4][vcodec^=avc1]/best[ext=mp4]/best',
    '-o', outTemplate,
    url
  ]

  try {
    await execFileAsync(bin, args, {
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024
    })
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error('File "./yt-dlp" tidak ditemukan di folder root proyek.')
    }
    if (err?.code === 'EACCES') {
      throw new Error('File "./yt-dlp" belum bisa dieksekusi. Jalankan: chmod +x ./yt-dlp')
    }
    const stderr = String(err?.stderr || '').trim()
    const lastLine = stderr.split('\n').filter(Boolean).pop() || err?.message || 'Gagal menjalankan yt-dlp'
    throw new Error(lastLine)
  }

  return collectDownloadedFiles(outDir)
}

export default {
  command: ['ig'],
  execute: async (conn, m, { text = '', args = [], prefix = '.', command = 'ig' }) => {
    const cmdLabel = `${prefix}${command || 'ig'}`
    const rawInput = String(
      text ||
        (Array.isArray(args) ? args.join(' ') : '') ||
        m.quoted?.text ||
        ''
    ).trim()

    const targetUrl = extractUrlFromText(rawInput)
    if (!targetUrl) {
      await replyText(
        m,
        `*INSTAGRAM DOWNLOADER*\n` +
          `> _*• Download:*_ \`${cmdLabel} [link]\`\n\n` +
          `*C O N T O H:*\n` +
          `> *• ${cmdLabel}* \`https://www.instagram.com/reel/xxxxx/\``
      )
      return
    }

    if (!IG_URL_REGEX.test(targetUrl)) {
      await replyText(m, '*[❗] Pastikan link Instagram nya sudah benar!*')
      return
    }

    await safeReact(m, '⏳')
    fs.mkdirSync(TMP_ROOT, { recursive: true })
    const jobDir = fs.mkdtempSync(path.join(TMP_ROOT, 'job-'))

    await acquireSlot()
    try {
      const files = await runYtDlpDownload(targetUrl, jobDir)
      const mediaFiles = files.filter((f) => isVideoFile(f) || isImageFile(f))

      if (mediaFiles.length === 0) {
        await safeReact(m, '❌')
        await replyText(
          m,
          '❌ Tidak ada media yang ditemukan. Pastikan postingan/reels bersifat publik dan link valid.'
        )
        return
      }

      let sentCount = 0
      for (let i = 0; i < mediaFiles.length; i++) {
        const filePath = mediaFiles[i]
        const caption = mediaFiles.length > 1 ? `Media ${i + 1}/${mediaFiles.length}` : ''

        try {
          if (isVideoFile(filePath)) {
            let finalPath = filePath
            try {
              finalPath = await prepareVideoForWhatsApp(filePath, jobDir, i + 1)
            } catch (convErr) {
              console.warn('[IG FFMPEG FALLBACK]', convErr?.message || convErr)
            }

            const stat = fs.statSync(finalPath)
            if (!stat.size) throw new Error('Buffer video kosong.')
            if (stat.size > MAX_MEDIA_BYTES) {
              throw new Error('Ukuran video melebihi 50 MB.')
            }

            const videoBuf = fs.readFileSync(finalPath)
            if (typeof m.Video === 'function') {
              await m.Video(videoBuf, caption)
            } else {
              await conn.sendMessage(
                m.chat,
                { video: videoBuf, mimetype: 'video/mp4', caption },
                { quoted: m }
              )
            }
          } else {
            const imgBuf = fs.readFileSync(filePath)
            if (!imgBuf.length) throw new Error('Buffer gambar kosong.')
            if (typeof m.Image === 'function') {
              await m.Image(imgBuf, caption)
            } else {
              await conn.sendMessage(
                m.chat,
                { image: imgBuf, mimetype: 'image/jpeg', caption },
                { quoted: m }
              )
            }
          }
          sentCount += 1
        } catch (sendErr) {
          console.error(`[IG SEND ERROR ${i + 1}]`, sendErr)
          if (i === mediaFiles.length - 1 && sentCount === 0) {
            await replyText(m, `🚨 Gagal mengirim media ${i + 1}: ${sendErr.message || sendErr}`)
          }
        }
      }

      await safeReact(m, sentCount > 0 ? '✅' : '❌')
    } catch (err) {
      await safeReact(m, '❌')
      console.error('[IG ERROR]', err)
      await replyText(
        m,
        `❌ Terjadi kesalahan saat memproses permintaan.\n\n*Pesan Error:* ${err.message || err}`
      )
    } finally {
      releaseSlot()
      try {
        fs.rmSync(jobDir, { recursive: true, force: true })
      } catch {
        // Abaikan error hapus folder sementara
      }
    }
  }
}