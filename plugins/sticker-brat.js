import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import config from '../config.js'
import { writeExif } from '../lib/exif.js'

const execFileAsync = promisify(execFile)
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'

// Simpan cache di folder temp OS agar aman dari permission error & tidak terbaca sebagai plugin
const CACHE_DIR = path.join(os.tmpdir(), 'brat-plugin-cache')
const EMOJI_CACHE_DIR = path.join(CACHE_DIR, 'emoji')
mkdirSync(EMOJI_CACHE_DIR, { recursive: true })

const FONT_URL =
  'https://cdn.jsdelivr.net/gh/Napoleon-Fibonacci/assets@main/font/impact.ttf'
const FONT_PATH = path.join(CACHE_DIR, 'impact.ttf')

const THEMES = {
  black: { bg: '#000000', text: '#ffffff' },
  white: { bg: '#ffffff', text: '#000000' },
  green: { bg: '#8ace00', text: '#000000' },
}

const EMOJI_REGEX =
  /(\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu

const emojiImageCache = new Map()
let activeFontFamily = 'Impact'
let fontInitialized = false

async function getCanvasModule() {
  try {
    return await import('@napi-rs/canvas')
  } catch {
    throw new Error(
      'Package "@napi-rs/canvas" belum terpasang. Jalankan: npm install @napi-rs/canvas'
    )
  }
}

async function downloadFile(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  writeFileSync(dest, buf)
  return buf
}

async function ensureFont(GlobalFonts) {
  if (fontInitialized) return activeFontFamily

  try {
    if (existsSync(FONT_PATH) && statSync(FONT_PATH).size < 10000) {
      rmSync(FONT_PATH, { force: true })
    }
    if (!existsSync(FONT_PATH)) {
      const buf = await downloadFile(FONT_URL, FONT_PATH)
      if (buf.length < 10000) {
        rmSync(FONT_PATH, { force: true })
        throw new Error('File font tidak valid')
      }
    }
    GlobalFonts.registerFromPath(FONT_PATH, 'Impact')
    activeFontFamily = 'Impact'
  } catch {
    // Fallback ke font sistem jika download font gagal
    activeFontFamily = 'sans-serif'
  }

  fontInitialized = true
  return activeFontFamily
}

// --- Helper Emoji Mandiri ---

function splitTextAndEmojis(text) {
  const tokens = []
  let lastIndex = 0
  EMOJI_REGEX.lastIndex = 0

  let match
  while ((match = EMOJI_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, match.index) })
    }
    tokens.push({ type: 'emoji', value: match[0] })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) })
  }
  return tokens
}

function emojiToCodePoint(emoji) {
  const hasZwj = emoji.includes('\u200D')
  const points = []
  for (const char of emoji) {
    const cp = char.codePointAt(0)
    if (!hasZwj && cp === 0xfe0f) continue
    points.push(cp.toString(16))
  }
  return points.join('-')
}

async function getTwemojiImage(emoji, loadImage) {
  const cp = emojiToCodePoint(emoji)
  if (!cp) return null
  if (emojiImageCache.has(cp)) return emojiImageCache.get(cp)

  const filePath = path.join(EMOJI_CACHE_DIR, `${cp}.png`)
  try {
    if (!existsSync(filePath)) {
      const url = `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${cp}.png`
      await downloadFile(url, filePath)
    }
    const img = await loadImage(filePath)
    emojiImageCache.set(cp, img)
    return img
  } catch {
    emojiImageCache.set(cp, null)
    return null
  }
}

function measureTextCustom(ctx, text, fontSize, fontFamily) {
  ctx.font = `${fontSize}px ${fontFamily}`
  const tokens = splitTextAndEmojis(text)
  let width = 0
  for (const token of tokens) {
    if (token.type === 'emoji') {
      width += fontSize * 1.05
    } else {
      width += ctx.measureText(token.value).width
    }
  }
  return width
}

async function drawTextWithEmojis(ctx, text, x, y, fontSize, fontFamily, loadImage) {
  ctx.font = `${fontSize}px ${fontFamily}`
  const tokens = splitTextAndEmojis(text)
  let curX = x

  for (const token of tokens) {
    if (token.type === 'emoji') {
      const img = await getTwemojiImage(token.value, loadImage)
      if (img) {
        ctx.drawImage(img, curX, y + fontSize * 0.05, fontSize, fontSize)
      } else {
        ctx.fillText(token.value, curX, y)
      }
      curX += fontSize * 1.05
    } else {
      ctx.fillText(token.value, curX, y)
      curX += ctx.measureText(token.value).width
    }
  }
}

// --- Layout & Rendering Canvas ---

function wrapText(ctx, text, maxWidth, fontSize, fontFamily) {
  ctx.font = `${fontSize}px ${fontFamily}`
  const words = text.split(/\s+/).filter(Boolean)
  const lines = []
  let cur = ''
  for (const word of words) {
    const test = cur ? cur + ' ' + word : word
    if (measureTextCustom(ctx, test, fontSize, fontFamily) > maxWidth && cur) {
      lines.push(cur)
      cur = word
    } else {
      cur = test
    }
  }
  if (cur) lines.push(cur)
  return lines
}

function fitsAt(ctx, text, fontSize, maxWidth, maxHeight, lineGap, fontFamily) {
  const lines = wrapText(ctx, text, maxWidth, fontSize, fontFamily)
  const words = text.split(/\s+/).filter(Boolean)
  const longestWord = Math.max(
    ...words.map((w) => measureTextCustom(ctx, w, fontSize, fontFamily))
  )
  const totalHeight = lines.length * (fontSize + lineGap) - lineGap
  return longestWord <= maxWidth && totalHeight <= maxHeight
}

function findBestFontSize(ctx, text, maxWidth, maxHeight, lineGap, fontFamily) {
  let lo = 10
  let hi = 700
  let best = lo

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (fitsAt(ctx, text, mid, maxWidth, maxHeight, lineGap, fontFamily)) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function easeOutBack(x) {
  const c1 = 1.4
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2)
}

function calculateWordLayout(
  ctx,
  fullText,
  maxWidth,
  maxHeight,
  lineGap,
  margin,
  padding,
  boxSize,
  fontFamily
) {
  const fontSize = findBestFontSize(
    ctx,
    fullText,
    maxWidth,
    maxHeight,
    lineGap,
    fontFamily
  )
  ctx.font = `${fontSize}px ${fontFamily}`
  const defaultSpaceWidth = ctx.measureText(' ').width

  const fullLines = wrapText(ctx, fullText, maxWidth, fontSize, fontFamily)
  const totalTextHeight = fullLines.length * (fontSize + lineGap) - lineGap
  const startY = margin + (boxSize - totalTextHeight) / 2

  const wordLayouts = []
  let currentY = startY

  for (let l = 0; l < fullLines.length; l++) {
    const line = fullLines[l]
    const lineWords = line.split(' ').filter(Boolean)
    const isLastLine = l === fullLines.length - 1

    const totalWordsW = lineWords.reduce(
      (acc, w) => acc + measureTextCustom(ctx, w, fontSize, fontFamily),
      0
    )

    let spaceBetween = defaultSpaceWidth
    if (!isLastLine && lineWords.length > 1) {
      spaceBetween = (maxWidth - totalWordsW) / (lineWords.length - 1)
    }

    let currentX = margin + padding

    for (const word of lineWords) {
      const wordW = measureTextCustom(ctx, word, fontSize, fontFamily)
      wordLayouts.push({
        text: word,
        x: currentX,
        y: currentY,
        w: wordW,
        h: fontSize,
      })
      currentX += wordW + spaceBetween
    }
    currentY += fontSize + lineGap
  }

  return { fontSize, wordLayouts }
}

async function renderCanvas({
  createCanvas,
  loadImage,
  fontFamily,
  wordLayouts,
  fontSize,
  wordStates,
  theme,
  blurAmount,
  highlightProgress = 0,
  margin = 70,
  size = 1000,
}) {
  const selectedTheme = THEMES[theme] || THEMES.white
  const boxSize = size - margin * 2

  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = selectedTheme.bg
  ctx.fillRect(0, 0, size, size)

  if (!wordLayouts || wordLayouts.length === 0) return canvas

  ctx.save()
  ctx.beginPath()
  ctx.rect(margin, margin, boxSize, boxSize)
  ctx.clip()

  ctx.fillStyle = selectedTheme.text
  ctx.font = `${fontSize}px ${fontFamily}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'

  if (blurAmount > 0) ctx.filter = `blur(${blurAmount}px)`

  for (let idx = 0; idx < wordLayouts.length; idx++) {
    const item = wordLayouts[idx]
    const state = wordStates[idx] || { scale: 0, alpha: 0, visible: false }

    if (!state.visible) continue

    const centerX = item.x + item.w / 2
    const centerY = item.y + fontSize / 2

    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, state.alpha))

    if (state.scale !== 1.0) {
      ctx.translate(centerX, centerY)
      ctx.scale(state.scale, state.scale)
      ctx.translate(-centerX, -centerY)
    }

    await drawTextWithEmojis(
      ctx,
      item.text,
      item.x,
      item.y,
      fontSize,
      fontFamily,
      loadImage
    )
    ctx.restore()
  }

  if (highlightProgress > 0 && highlightProgress <= 1) {
    const totalDist = boxSize * 2.8
    const curr = margin - boxSize * 1.0 + highlightProgress * totalDist
    const sweepW = boxSize * 0.95

    const grad = ctx.createLinearGradient(
      curr,
      curr,
      curr + sweepW,
      curr + sweepW
    )

    grad.addColorStop(0.0, 'rgba(255, 255, 255, 0)')
    grad.addColorStop(0.1, 'rgba(255, 255, 255, 0.35)')
    grad.addColorStop(0.25, 'rgba(255, 255, 255, 0.95)')
    grad.addColorStop(0.38, 'rgba(255, 255, 255, 0.35)')
    grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.05)')
    grad.addColorStop(0.52, 'rgba(255, 255, 255, 0.05)')
    grad.addColorStop(0.6, 'rgba(255, 255, 255, 0.35)')
    grad.addColorStop(0.75, 'rgba(255, 255, 255, 0.95)')
    grad.addColorStop(0.88, 'rgba(255, 255, 255, 0.35)')
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0)')

    ctx.fillStyle = grad
    ctx.fillRect(margin, margin, boxSize, boxSize)
  }

  ctx.restore()
  return canvas
}

async function addStickerMetadata(webpBuffer, { packName, packAuthor }) {
  try {
    if (typeof writeExif === 'function') {
      const stamped = await writeExif(
        { data: webpBuffer, mimetype: 'image/webp' },
        { packname: packName, author: packAuthor }
      )
      if (Buffer.isBuffer(stamped) && stamped.length > 0) return stamped
    }
  } catch {}

  try {
    const webpmuxNs = await import('node-webpmux')
    const Image = webpmuxNs.Image || webpmuxNs.default?.Image
    if (!Image) return webpBuffer

    const img = new Image()
    await img.load(webpBuffer)

    const json = {
      'sticker-pack-id': `brat.sticker.${Date.now()}`,
      'sticker-pack-name': packName,
      'sticker-pack-publisher': packAuthor,
      emojis: ['🐐'],
    }

    const exifAttr = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
      0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ])
    const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf-8')
    const exif = Buffer.concat([exifAttr, jsonBuffer])
    exif.writeUIntLE(jsonBuffer.length, 14, 4)

    img.exif = exif
    return await img.save(null)
  } catch {
    return webpBuffer
  }
}

function buildAnimationTasks(wordLayouts, { fps, holdDuration }) {
  const frameStepTime = 1 / fps
  const totalWords = wordLayouts.length
  const tasks = []

  tasks.push({
    wordStates: wordLayouts.map(() => ({ scale: 0, alpha: 0, visible: false })),
    highlightProgress: 0,
    duration: 0.15,
  })

  const staggerFrames = Math.max(1, Math.round((5 / 60) * fps))
  const bounceFramesCount = Math.max(3, Math.round((28 / 60) * fps))
  const totalBounceFrames =
    (totalWords - 1) * staggerFrames + bounceFramesCount

  for (let f = 0; f < totalBounceFrames; f++) {
    const wordStates = wordLayouts.map((_, i) => {
      const startFrame = i * staggerFrames
      const currentFrame = f - startFrame

      if (currentFrame < 0) return { scale: 0, alpha: 0, visible: false }
      if (currentFrame >= bounceFramesCount)
        return { scale: 1.0, alpha: 1.0, visible: true }

      const prog = currentFrame / (bounceFramesCount - 1)
      const bounceFactor = easeOutBack(prog)
      const scale = 0.2 + 0.8 * bounceFactor
      const alpha = Math.min(1.0, prog * 1.8)
      return { scale, alpha, visible: true }
    })

    const highlightProgress = (f + 1) / totalBounceFrames
    tasks.push({ wordStates, highlightProgress, duration: frameStepTime })
  }

  const secondHighlightFrames = Math.max(3, Math.round((38 / 60) * fps))
  const allVisibleStates = wordLayouts.map(() => ({
    scale: 1.0,
    alpha: 1.0,
    visible: true,
  }))

  for (let hf = 0; hf < secondHighlightFrames; hf++) {
    const highlightProgress = (hf + 1) / secondHighlightFrames
    tasks.push({
      wordStates: allVisibleStates,
      highlightProgress,
      duration: frameStepTime,
    })
  }

  tasks.push({
    wordStates: allVisibleStates,
    highlightProgress: 0,
    duration: holdDuration,
  })

  return tasks
}

async function renderFrameSequence({
  text,
  theme,
  blur,
  size,
  margin,
  padding,
  lineGap,
  fps,
  holdDuration,
  fastProgress,
}) {
  const { createCanvas, loadImage, GlobalFonts } = await getCanvasModule()
  const fontFamily = await ensureFont(GlobalFonts)
  const blurAmount = [0, 1, 2, 3].includes(blur) ? blur : 0

  if (!text.trim()) throw new Error('Teks kosong')

  const boxSize = size - margin * 2
  const maxWidth = boxSize - padding * 2
  const maxHeight = boxSize - padding * 2

  const dummyCanvas = createCanvas(size, size)
  const dummyCtx = dummyCanvas.getContext('2d')

  const { fontSize, wordLayouts } = calculateWordLayout(
    dummyCtx,
    text,
    maxWidth,
    maxHeight,
    lineGap,
    margin,
    padding,
    boxSize,
    fontFamily
  )

  const tasks = buildAnimationTasks(wordLayouts, { fps, holdDuration })
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'brat-'))

  const renderFrame = async (task, index) => {
    const canvas = await renderCanvas({
      createCanvas,
      loadImage,
      fontFamily,
      wordLayouts,
      fontSize,
      wordStates: task.wordStates,
      theme,
      blurAmount,
      highlightProgress: task.highlightProgress,
      margin,
      size,
    })
    const buffer = await canvas.encode('png')
    const framePath = path.join(
      tmpDir,
      `frame-${String(index + 1).padStart(5, '0')}.png`
    )
    writeFileSync(framePath, buffer)
    return { path: framePath, duration: task.duration }
  }

  let framePaths
  if (fastProgress) {
    framePaths = await Promise.all(tasks.map((task, i) => renderFrame(task, i)))
  } else {
    framePaths = []
    for (let i = 0; i < tasks.length; i++) {
      framePaths.push(await renderFrame(tasks[i], i))
    }
  }

  return { tmpDir, framePaths }
}

function writeConcatFile(tmpDir, framePaths) {
  const manifestLines = []
  for (let i = 0; i < framePaths.length; i++) {
    manifestLines.push(
      `file '${framePaths[i].path.replace(/'/g, "'\\''")}'`
    )
    manifestLines.push(`duration ${framePaths[i].duration}`)
  }
  manifestLines.push(
    `file '${framePaths[framePaths.length - 1].path.replace(/'/g, "'\\''")}'`
  )

  const concatPath = path.join(tmpDir, 'concat.txt')
  writeFileSync(concatPath, manifestLines.join('\n'))
  return concatPath
}

async function runFfmpeg(args) {
  try {
    await execFileAsync(FFMPEG, args)
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('Binary "ffmpeg" tidak ditemukan di server/panel.')
    }
    throw new Error(err.stderr?.split('\n').slice(-4).join(' ').trim() || err.message)
  }
}

export async function generateBratSticker({
  text = 'Halo',
  theme = 'white',
  packName = 'Made With',
  packAuthor = 'Bot',
} = {}) {
  const { createCanvas, loadImage, GlobalFonts } = await getCanvasModule()
  const fontFamily = await ensureFont(GlobalFonts)
  if (!text.trim()) throw new Error('Teks kosong')

  const size = 512
  const margin = 36
  const padding = 20
  const lineGap = 8
  const boxSize = size - margin * 2
  const maxWidth = boxSize - padding * 2
  const maxHeight = boxSize - padding * 2

  const dummyCanvas = createCanvas(size, size)
  const dummyCtx = dummyCanvas.getContext('2d')

  const { fontSize, wordLayouts } = calculateWordLayout(
    dummyCtx,
    text,
    maxWidth,
    maxHeight,
    lineGap,
    margin,
    padding,
    boxSize,
    fontFamily
  )

  const allVisible = wordLayouts.map(() => ({
    scale: 1,
    alpha: 1,
    visible: true,
  }))

  const canvas = await renderCanvas({
    createCanvas,
    loadImage,
    fontFamily,
    wordLayouts,
    fontSize,
    wordStates: allVisible,
    theme,
    blurAmount: 0,
    highlightProgress: 0,
    margin,
    size,
  })

  const webpBuffer = await canvas.encode('webp')
  return addStickerMetadata(webpBuffer, { packName, packAuthor })
}

export async function generateBratAnimatedSticker({
  text = 'Halo',
  theme = 'white',
  blur = 0,
  fps = 20,
  holdDuration = 0.8,
  packName = 'Made With',
  packAuthor = 'Bot',
} = {}) {
  const size = 512
  const margin = 36
  const padding = 20
  const lineGap = 8

  const { tmpDir, framePaths } = await renderFrameSequence({
    text,
    theme,
    blur,
    size,
    margin,
    padding,
    lineGap,
    fps,
    holdDuration,
    fastProgress: true,
  })

  try {
    const concatPath = writeConcatFile(tmpDir, framePaths)
    const outPath = path.join(tmpDir, 'sticker.webp')

    await runFfmpeg([
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath,
      '-vf',
      `fps=${fps},scale=${size}:${size}`,
      '-loop',
      '0',
      '-an',
      '-vsync',
      '0',
      '-c:v',
      'libwebp',
      '-lossless',
      '0',
      '-q:v',
      '60',
      '-preset',
      'default',
      outPath,
    ])

    const webpBuffer = readFileSync(outPath)
    return addStickerMetadata(webpBuffer, { packName, packAuthor })
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function generateBratVideo({
  text = 'Halo Guys',
  theme = 'white',
  blur = 0,
  holdDuration = 1.5,
  fastProgress = false,
} = {}) {
  const size = 1000
  const margin = 70
  const padding = 40
  const lineGap = 15
  const fps = 60

  const { tmpDir, framePaths } = await renderFrameSequence({
    text,
    theme,
    blur,
    size,
    margin,
    padding,
    lineGap,
    fps,
    holdDuration,
    fastProgress,
  })

  try {
    const concatPath = writeConcatFile(tmpDir, framePaths)
    const outPath = path.join(os.tmpdir(), `brat-${Date.now()}.mp4`)

    await runFfmpeg([
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath,
      '-vf',
      'fps=60,scale=1000:1000',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outPath,
    ])

    return outPath
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function safeReact(conn, m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
    return
  }
  if (m?.key) {
    await conn
      .sendMessage(m.chat, { react: { text: emoji, key: m.key } }, { quoted: m })
      .catch(() => {})
  }
}

export default {
  command: ['brat', 'brata', 'bratgif', 'bratvideo', 'bratvid'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'brat' }) => {
    const cmd = String(command || 'brat').toLowerCase()

    const rawText =
      typeof text === 'string' && text.length > 0
        ? text
        : String(m?.body || m?.text || '').replace(new RegExp(`^[.!#/]?${cmd}\\s*`, 'i'), '')

    const quotedText =
      m?.quoted && typeof m.quoted.text === 'string' ? m.quoted.text : ''
    let input = (rawText || quotedText).trim()

    let theme = 'white'
    const themeMatch = input.match(/^--(white|black|green)\b\s*/i)
    if (themeMatch) {
      theme = themeMatch[1].toLowerCase()
      input = input.replace(themeMatch[0], '').trim()
    }

    if (!input) {
      return m.reply(
        `*Contoh Penggunaan:*\n` +
          `• Stiker Statis: *${prefix}brat halo dunia*\n` +
          `• Stiker Animasi: *${prefix}brata halo dunia*\n` +
          `• GIF / Video: *${prefix}bratgif halo dunia*\n` +
          `• Tema Warna: *${prefix}brat --green halo dunia*`
      )
    }

    const packName = config?.packname || global.packname || 'Made With'
    const packAuthor = config?.author || global.author || 'Bot'

    await safeReact(conn, m, '🎨')

    try {
      if (cmd === 'bratvideo' || cmd === 'bratvid' || cmd === 'bratgif') {
        const videoPath = await generateBratVideo({ text: input, theme })
        try {
          const videoBuffer = readFileSync(videoPath)
          if (typeof m.Video === 'function') {
            await m.Video(videoBuffer, '')
          } else {
            await conn.sendMessage(
              m.chat,
              {
                video: videoBuffer,
                gifPlayback: cmd === 'bratgif',
                mimetype: 'video/mp4',
              },
              { quoted: m }
            )
          }
        } finally {
          if (existsSync(videoPath)) {
            rmSync(videoPath, { force: true })
          }
        }
      } else if (cmd === 'brata') {
        const stickerBuffer = await generateBratAnimatedSticker({
          text: input,
          theme,
          packName,
          packAuthor,
        })
        await conn.sendMessage(
          m.chat,
          { sticker: stickerBuffer, mimetype: 'image/webp' },
          { quoted: m }
        )
      } else {
        const stickerBuffer = await generateBratSticker({
          text: input,
          theme,
          packName,
          packAuthor,
        })
        await conn.sendMessage(
          m.chat,
          { sticker: stickerBuffer, mimetype: 'image/webp' },
          { quoted: m }
        )
      }

      await safeReact(conn, m, '✅')
    } catch (e) {
      await safeReact(conn, m, '❌')
      console.error('Error Brat Plugin:', e)
      await m.reply(`🚨 Gagal membuat Brat: ${e?.message || e}`)
    }
  },
}