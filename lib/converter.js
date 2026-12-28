import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpDir = path.join(__dirname, '../tmp')

function ensureTmpDir() {
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true })
  }
}

function ffmpegConvert(buffer, args = [], ext = '', ext2 = '') {
  return new Promise(async (resolve, reject) => {
    try {
      ensureTmpDir()
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const tmp = path.join(tmpDir, `${stamp}.${ext || 'bin'}`)
      const out = `${tmp}.${ext2 || 'bin'}`

      await fs.promises.writeFile(tmp, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer))

      spawn('ffmpeg', ['-y', '-i', tmp, ...args, out])
        .on('error', (err) => {
          fs.promises.unlink(tmp).catch(() => {})
          reject(err)
        })
        .on('close', async (code) => {
          try {
            await fs.promises.unlink(tmp).catch(() => {})
            if (code !== 0) {
              await fs.promises.unlink(out).catch(() => {})
              return reject(new Error(`ffmpeg keluar dengan kode ${code}`))
            }
            const data = await fs.promises.readFile(out)
            resolve({
              data,
              filename: out,
              delete: () => fs.promises.unlink(out).catch(() => {})
            })
          } catch (e) {
            reject(e)
          }
        })
    } catch (e) {
      reject(e)
    }
  })
}

export function toPTT(buffer, ext = 'mp3') {
  return ffmpegConvert(
    buffer,
    ['-vn', '-c:a', 'libopus', '-b:a', '128k', '-vbr', 'on'],
    ext,
    'ogg'
  )
}

export function toAudio(buffer, ext = 'mp3') {
  return ffmpegConvert(
    buffer,
    [
      '-vn',
      '-c:a',
      'libopus',
      '-b:a',
      '128k',
      '-vbr',
      'on',
      '-compression_level',
      '10'
    ],
    ext,
    'opus'
  )
}

export function toVideo(buffer, ext = 'mp4') {
  return ffmpegConvert(
    buffer,
    [
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-ab',
      '128k',
      '-ar',
      '44100',
      '-crf',
      '32',
      '-preset',
      'slow'
    ],
    ext,
    'mp4'
  )
}

export default {
  toAudio,
  toPTT,
  toVideo
}