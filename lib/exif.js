import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import ffmpeg from 'fluent-ffmpeg'
import webp from 'node-webpmux'

const tmpDir = path.join(os.tmpdir(), 'zapo-exif')

function ensureTmpDir() {
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true })
  }
}

function makeTmpFile(ext) {
  ensureTmpDir()
  const name = `${crypto.randomBytes(8).toString('hex')}.${ext}`
  return path.join(tmpDir, name)
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {}
}

export async function imageToWebp(media) {
  const input = Buffer.isBuffer(media) ? media : Buffer.from(media)
  const tmpFileIn = makeTmpFile('jpg')
  const tmpFileOut = makeTmpFile('webp')

  fs.writeFileSync(tmpFileIn, input)

  try {
    await new Promise((resolve, reject) => {
      ffmpeg(tmpFileIn)
        .on('error', reject)
        .on('end', () => resolve(true))
        .addOutputOptions([
          '-vcodec',
          'libwebp',
          '-vf',
          "scale='min(320,iw)':min'(320,ih)':force_original_aspect_ratio=decrease,fps=15,pad=320:320:-1:-1:color=white@0.0,split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse"
        ])
        .toFormat('webp')
        .save(tmpFileOut)
    })

    return fs.readFileSync(tmpFileOut)
  } finally {
    safeUnlink(tmpFileIn)
    safeUnlink(tmpFileOut)
  }
}

export async function videoToWebp(media) {
  const input = Buffer.isBuffer(media) ? media : Buffer.from(media)
  const tmpFileIn = makeTmpFile('mp4')
  const tmpFileOut = makeTmpFile('webp')

  fs.writeFileSync(tmpFileIn, input)

  try {
    await new Promise((resolve, reject) => {
      ffmpeg(tmpFileIn)
        .on('error', reject)
        .on('end', () => resolve(true))
        .addOutputOptions([
          '-vcodec',
          'libwebp',
          '-vf',
          "scale='min(320,iw)':min'(320,ih)':force_original_aspect_ratio=decrease,fps=15,pad=320:320:-1:-1:color=white@0.0,split [a][b]; [a] palettegen=reserve_transparent=on:transparency_color=ffffff [p]; [b][p] paletteuse",
          '-loop',
          '0',
          '-ss',
          '00:00:00',
          '-t',
          '00:00:05',
          '-preset',
          'default',
          '-an',
          '-vsync',
          '0'
        ])
        .toFormat('webp')
        .save(tmpFileOut)
    })

    return fs.readFileSync(tmpFileOut)
  } finally {
    safeUnlink(tmpFileIn)
    safeUnlink(tmpFileOut)
  }
}

function buildExifBuffer(metadata = {}) {
  const json = {
    'sticker-pack-id': metadata.packId || 'https://github.com/zapo-bot',
    'sticker-pack-name': metadata.packname || 'ZapoBot',
    'sticker-pack-publisher': metadata.author || 'Bot',
    emojis: metadata.categories || ['']
  }

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ])
  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8')
  const exif = Buffer.concat([exifAttr, jsonBuff])
  exif.writeUIntLE(jsonBuff.length, 14, 4)
  return exif
}

async function applyExif(webpBuffer, metadata = {}) {
  if (!metadata.packname && !metadata.author) return webpBuffer

  const tmpFileIn = makeTmpFile('webp')
  const tmpFileOut = makeTmpFile('webp')

  fs.writeFileSync(tmpFileIn, webpBuffer)

  try {
    const img = new webp.Image()
    await img.load(tmpFileIn)
    img.exif = buildExifBuffer(metadata)
    await img.save(tmpFileOut)
    return fs.readFileSync(tmpFileOut)
  } finally {
    safeUnlink(tmpFileIn)
    safeUnlink(tmpFileOut)
  }
}

export async function writeExifImg(media, metadata = {}) {
  const webpBuffer = await imageToWebp(media)
  return applyExif(webpBuffer, metadata)
}

export async function writeExifVid(media, metadata = {}) {
  const webpBuffer = await videoToWebp(media)
  return applyExif(webpBuffer, metadata)
}

export async function writeExif(media, metadata = {}) {
  const buff = media?.data ? media.data : media
  const mime = media?.mimetype || ''
  if (/webp/i.test(mime)) return applyExif(Buffer.from(buff), metadata)
  if (/image/i.test(mime)) return writeExifImg(buff, metadata)
  if (/video/i.test(mime)) return writeExifVid(buff, metadata)
  return writeExifImg(buff, metadata)
}

export default {
  imageToWebp,
  videoToWebp,
  writeExifImg,
  writeExifVid,
  writeExif
}