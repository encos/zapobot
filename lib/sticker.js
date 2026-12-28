import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { Sticker, StickerTypes } from 'wa-sticker-formatter'
import { config } from '../config.js'

const execFileAsync = promisify(execFile)

export async function writeExifSticker(buffer, { packname, author, isVideo = false } = {}) {
  const finalPack = packname ?? config.sticker.packname
  const finalAuthor = author ?? config.sticker.author

  if (!isVideo) {
    const sticker = new Sticker(buffer, {
      pack: finalPack,
      author: finalAuthor,
      type: StickerTypes.FULL,
      quality: 80
    })
    return sticker.toBuffer()
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapo-sticker-'))
  const inPath = path.join(tmpDir, 'input.mp4')
  const outPath = path.join(tmpDir, 'output.webp')

  try {
    fs.writeFileSync(inPath, buffer)
    await execFileAsync('ffmpeg', [
      '-i', inPath,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      '-c:v', 'libwebp',
      '-loop', '0',
      '-preset', 'default',
      '-an',
      '-vsync', '0',
      outPath
    ])
    return fs.readFileSync(outPath)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function addStickerMetadata(webpBuffer, packname, author) {
  const sticker = new Sticker(webpBuffer, {
    pack: packname ?? config.sticker.packname,
    author: author ?? config.sticker.author,
    type: StickerTypes.FULL,
    quality: 85
  })
  return sticker.toBuffer()
}