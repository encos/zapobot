import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import config from '../config.js'
import { proto } from '../lib/simple.js'
import { writeExif } from '../lib/exif.js'
import { detectVideoCrop } from '../lib/video-crop.js'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const MAX_SECONDS = 20
const WEBP_LIMIT = 980 * 1024
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'stca')
const OPUS_MIME = 'audio/ogg; codecs=opus'
const WEBP_MIME = 'image/webp'

const OPUS_ARGS = [
  '-vn',
  '-map_metadata', '-1',
  '-af', 'aresample=async=1:first_pts=0',
  '-c:a', 'libopus',
  '-application', 'voip',
  '-b:a', '48k',
  '-vbr', 'on',
  '-ar', '48000',
  '-ac', '1',
  '-f', 'ogg'
]

const WEBP_PROFILES = [
  { inner: 512, fps: 15, quality: 62 },
  { inner: 480, fps: 12, quality: 52 },
  { inner: 420, fps: 12, quality: 44 },
  { inner: 360, fps: 10, quality: 38 },
  { inner: 320, fps: 10, quality: 32 }
]

function varint(value) {
  const bytes = []
  let rest = value
  do {
    const chunk = rest & 0x7f
    rest = Math.floor(rest / 128)
    bytes.push(rest ? chunk | 0x80 : chunk)
  } while (rest)
  return bytes
}

function lengthDelimited(id, payload) {
  return Uint8Array.from([...varint((id << 3) | 2), ...varint(payload.length), ...payload])
}

function parseOggOpusDuration(oggBuffer) {
  if (!Buffer.isBuffer(oggBuffer) || oggBuffer.length < 28) return 0
  let pos = oggBuffer.length
  while (pos > 0) {
    const idx = oggBuffer.lastIndexOf('OggS', pos - 1)
    if (idx === -1) break
    if (idx + 14 <= oggBuffer.length) {
      const granule = oggBuffer.readBigUInt64LE(idx + 6)
      if (granule > 0n && granule !== 0xffffffffffffffffn) {
        return Math.max(1, Math.min(MAX_SECONDS, Math.ceil(Number(granule) / 48000)))
      }
    }
    pos = idx
  }
  return 0
}

function buildWaveform(seed = 1) {
  return Uint8Array.from({ length: 64 }, (_, i) => {
    const wave = Math.sin((i + seed) * 0.45) * 24 + Math.cos(i * 0.9) * 14 + 46
    return Math.max(12, Math.min(92, Math.round(wave)))
  })
}

function transcode(source, recipe, extension, timeout = 60000) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true })
  const tag = randomUUID()
  const inFile = path.join(SCRATCH_DIR, `${tag}.src`)
  const outFile = path.join(SCRATCH_DIR, `${tag}.${extension}`)
  fs.writeFileSync(inFile, source)

  return new Promise((resolve, reject) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-threads', '2',
      '-i', inFile,
      ...recipe,
      outFile
    ])

    let log = ''
    let settled = false

    const settle = (error, output) => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      for (const file of [inFile, outFile]) {
        try { fs.unlinkSync(file) } catch {}
      }
      if (error) reject(error)
      else resolve(output)
    }

    const guard = setTimeout(() => {
      try { worker.kill('SIGKILL') } catch {}
    }, timeout)

    worker.stderr?.on('data', (chunk) => { log += chunk.toString() })
    worker.once('error', (error) => settle(error))
    worker.once('close', (code) => {
      if (code !== 0) {
        const tail = log.trim().slice(-180)
        return settle(new Error(`ffmpeg exit ${code}${tail ? ': ' + tail : ''}`))
      }
      try {
        if (!fs.existsSync(outFile)) return settle(new Error('ffmpeg tidak menghasilkan berkas'))
        settle(null, fs.readFileSync(outFile))
      } catch (error) {
        settle(error)
      }
    })
  })
}

function motionRecipe({ inner, fps, quality }, crop) {
  const vf = [
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`] : []),
    `fps=${fps}`,
    `scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos`,
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    'format=yuva420p'
  ].join(',')

  return [
    '-t', String(MAX_SECONDS),
    '-an',
    '-vf', vf,
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-compression_level', '4',
    '-q:v', String(quality),
    '-loop', '0',
    '-f', 'webp'
  ]
}

const toMotion = (source, profile, crop) =>
  transcode(source, motionRecipe(profile, crop), 'webp', 60000)

async function siftAudio(source) {
  try {
    const output = await transcode(source, ['-t', String(MAX_SECONDS), ...OPUS_ARGS], 'ogg', 45000)
    return output?.length ? output : null
  } catch {
    return null
  }
}

function looksWebp(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > 29 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  )
}

function inspectWebp(buffer) {
  if (!looksWebp(buffer)) throw new Error('Hasil konversi bukan WebP yang sah')
  switch (buffer.toString('latin1', 12, 16)) {
    case 'VP8 ':
      return {
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
        animated: false
      }
    case 'VP8L':
      return {
        width: 1 + (buffer[21] | ((buffer[22] & 0x3f) << 8)),
        height: 1 + ((buffer[22] >> 6) | (buffer[23] << 2) | ((buffer[24] & 0x0f) << 10)),
        animated: false
      }
    case 'VP8X':
      return {
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
        animated: (buffer[20] & 2) !== 0
      }
    default:
      throw new Error('Chunk WebP tidak dikenali')
  }
}

async function stampExif(buffer) {
  try {
    if (!looksWebp(buffer)) return buffer
    const packname = config.packname || global.packname || 'ZapoBot Pack'
    const author = config.author || global.author || 'Owner'
    const stamped = await writeExif({ data: buffer, mimetype: WEBP_MIME }, { packname, author })
    return looksWebp(stamped) ? stamped : buffer
  } catch {
    return buffer
  }
}

async function buildMotionSticker(source, hintSeconds = 0) {
  const raw = Buffer.from(source)
  const startIdx = hintSeconds > 14 ? 3 : hintSeconds > 8 ? 1 : 0
  let crop = null
  try {
    crop = await detectVideoCrop(raw, { ffmpeg: FFMPEG, scratchDir: SCRATCH_DIR })
  } catch {
    crop = null
  }

  let bestBytes = null
  for (let i = startIdx; i < WEBP_PROFILES.length; i++) {
    const encoded = await toMotion(raw, WEBP_PROFILES[i], crop)
    const stamped = await stampExif(encoded)
    bestBytes = stamped.length <= WEBP_LIMIT ? stamped : encoded
    if (bestBytes.length <= WEBP_LIMIT) break
  }

  return { bytes: bestBytes, meta: inspectWebp(bestBytes) }
}

function getUploadTarget(conn) {
  const candidates = [
    conn?._client?.message,
    conn?.client?.message,
    conn?.message,
    conn?._client?.mediaTransfer,
    conn?.client?.mediaTransfer,
    conn?.mediaTransfer
  ]

  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue
    if (typeof obj.upload === 'function') {
      return (buf, opts) => obj.upload.call(obj, buf, opts)
    }
    if (typeof obj.uploadMedia === 'function') {
      return (buf, opts) => obj.uploadMedia.call(obj, buf, opts)
    }
  }
  return null
}

async function deliverStickerAudio(conn, m, sticker) {
  if (!sticker.track?.length) throw new Error('Audio tidak tersedia untuk stiker ini.')

  const uploadFn = getUploadTarget(conn)
  if (!uploadFn) {
    throw new Error('Method upload media tidak ditemukan pada koneksi zapo-js.')
  }
  if (!proto?.Message?.AudioMessage?.encode) {
    throw new Error('proto.Message.AudioMessage tidak tersedia pada zapo-js.')
  }

  const [sound, visual] = await Promise.all([
    uploadFn(sticker.track, { type: 'audio', mimetype: OPUS_MIME }),
    uploadFn(sticker.bytes, { type: 'image', mimetype: WEBP_MIME })
  ])

  const oggDuration = parseOggOpusDuration(sticker.track)
  const fallbackDuration = Math.min(MAX_SECONDS, Math.ceil(Number(sticker.seconds || 0)))
  const durationSec = oggDuration || fallbackDuration || 1

  const soundMessage = proto.Message.AudioMessage.encode({
    ...sound,
    mimetype: OPUS_MIME,
    seconds: durationSec,
    ptt: true,
    waveform: buildWaveform(durationSec)
  }).finish()

  await conn.sendMessage(
    m.chat,
    {
      stickerMessage: {
        ...visual,
        mimetype: WEBP_MIME,
        width: 512,
        height: 512,
        isAnimated: sticker.meta.animated,
        $unknowns: [lengthDelimited(26, soundMessage)]
      }
    },
    { quoted: m }
  )
}

export default {
  command: ['sa'],
  execute: async (conn, m, { command, prefix = '.' }) => {
    const cmd = String(command || 'sa').toLowerCase()
    const q = m.quoted || m
    const payload = q.msg || q
    const mime = String(payload.mimetype || q.mimetype || '').toLowerCase()
    const mtype = q.mtype || ''

    const isVideo =
      mime.startsWith('video/') ||
      mtype === 'videoMessage' ||
      Boolean(q.message?.videoMessage || q.msg?.videoMessage)

    if (!isVideo) {
      return m.reply(
        `Kirim/Balas Video Bersuara Dengan Caption ${prefix}${cmd}\nDurasi Video Maksimal ${MAX_SECONDS} Detik`
      )
    }

    const vidMeta = q.message?.videoMessage || q.msg?.videoMessage || payload
    const seconds = Number(vidMeta.seconds || payload.seconds || 0)
    if (seconds > MAX_SECONDS) {
      return m.reply(`Maksimal durasi video untuk stiker audio adalah ${MAX_SECONDS} detik!`)
    }

    if (typeof m.react === 'function') {
      await m.react('⏳').catch(() => {})
    }

    try {
      const downloadFn =
        typeof q.download === 'function'
          ? () => q.download(false)
          : typeof m.download === 'function'
            ? () => m.download(false)
            : null

      if (!downloadFn) {
        throw new Error('Fungsi unduh video tidak tersedia.')
      }

      const raw = await downloadFn()
      if (!Buffer.isBuffer(raw) || !raw.length) {
        throw new Error('Video gagal diunduh.')
      }

      if (global.stiker_wait) await m.reply(String(global.stiker_wait))

      const [sticker, track] = await Promise.all([
        buildMotionSticker(raw, seconds),
        siftAudio(raw)
      ])

      if (!track) {
        if (typeof m.react === 'function') await m.react('❌').catch(() => {})
        return m.reply('Audio video tidak dapat diproses. Pastikan video memiliki suara lalu coba lagi.')
      }

      await deliverStickerAudio(conn, m, {
        bytes: sticker.bytes,
        meta: sticker.meta,
        track,
        seconds
      })

      if (typeof m.react === 'function') {
        await m.react('✅').catch(() => {})
      }
    } catch (err) {
      if (typeof m.react === 'function') {
        await m.react('❌').catch(() => {})
      }
      throw err
    }
  }
}