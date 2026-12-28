import chalk from 'chalk'

const BOX_WIDTH = 37

function safeColor(fn, text) {
  try {
    return typeof fn === 'function' ? fn(text) : text
  } catch {
    return text
  }
}

function formatJidDisplay(jid = '') {
  const raw = String(jid || '').trim()
  if (!raw || raw === 'unknown') return 'unknown'
  const base = raw.split('@')[0].split(':')[0].trim()
  return base || raw
}

function truncatePlain(text, maxLen) {
  const str = String(text ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (maxLen <= 0) return ''
  if (str.length <= maxLen) return str
  return maxLen === 1 ? '…' : `${str.slice(0, maxLen - 1)}…`
}

function fitRow(text, width = BOX_WIDTH) {
  const clean = truncatePlain(text, width)
  return clean.padEnd(width, ' ')
}

function wrapText(text, width) {
  const str = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!str) return ['']
  const safeWidth = Math.max(8, width)
  const lines = []
  for (let i = 0; i < str.length; i += safeWidth) {
    lines.push(str.slice(i, i + safeWidth))
  }
  return lines
}

function paintBorder(text) {
  return safeColor(chalk?.cyanBright || chalk?.cyan, text)
}

export function printLog(m = {}, command = '') {
  try {
    const time = new Date().toLocaleTimeString('id-ID', { hour12: false })
    const isGroup = Boolean(m?.isGroup)
    const scopeLabel = isGroup ? 'GROUP' : 'PRIVATE'
    const scopeColored = safeColor(isGroup ? chalk?.cyan : chalk?.magenta, scopeLabel)
    const cmdLabel = command ? `CMD ${String(command)}` : 'MSG'
    const cmdColored = safeColor(command ? chalk?.greenBright || chalk?.green : chalk?.gray, cmdLabel)

    const pushNameRaw = truncatePlain(m?.pushName || m?.name || 'User', 18)
    const pushNameColored = safeColor(chalk?.yellowBright || chalk?.yellow, pushNameRaw)
    const senderNum = formatJidDisplay(m?.sender)
    const chatNum = formatJidDisplay(m?.chat)

    const rawBody =
      typeof m?.body === 'string'
        ? m.body
        : m?.body == null
          ? ''
          : JSON.stringify(m.body)
    const preview = rawBody.replace(/\s+/g, ' ').trim().slice(0, 160) || '(no text)'

    const innerWidth = BOX_WIDTH
    const top = paintBorder(`╔${'═'.repeat(innerWidth + 2)}╗`)
    const mid = paintBorder(`╠${'═'.repeat(innerWidth + 2)}╣`)
    const bot = paintBorder(`╚${'═'.repeat(innerWidth + 2)}╝`)

    // Header: hitung lebar dari teks polos agar warna ANSI tidak menggeser garis kanan
    const headerPlain = truncatePlain(`${time} │ ${scopeLabel} │ ${cmdLabel}`, innerWidth)
    const headerColored = `${safeColor(chalk?.gray, time)} │ ${scopeColored} │ ${cmdColored}`
    const headerPad = Math.max(0, innerWidth - headerPlain.length)

    // User: cukup nama + nomor telepon (tanpa @whatsapp / @s.whatsapp.net / @lid)
    const userLabelPrefix = 'User   : '
    const userMeta = `${pushNameRaw} (${senderNum})`
    const userMetaFit = truncatePlain(userMeta, innerWidth - userLabelPrefix.length)
    const userColoredMeta = userMetaFit.replace(
      pushNameRaw,
      pushNameColored
    )
    const userPad = Math.max(0, innerWidth - (userLabelPrefix.length + userMetaFit.length))

    const chatLine = fitRow(`Chat   : ${chatNum}`, innerWidth)
    const msgPrefix = 'Pesan  : '
    const msgIndent = '         '
    const msgLines = wrapText(preview, innerWidth - msgPrefix.length).map((chunk, idx) => {
      const prefix = idx === 0 ? msgPrefix : msgIndent
      return fitRow(`${prefix}${chunk}`, innerWidth)
    })

    const output = [
      top,
      `${paintBorder('║')} ${headerColored}${' '.repeat(headerPad)} ${paintBorder('║')}`,
      mid,
      `${paintBorder('║')} ${userLabelPrefix}${userColoredMeta}${' '.repeat(userPad)} ${paintBorder('║')}`,
      `${paintBorder('║')} ${chatLine} ${paintBorder('║')}`,
      ...msgLines.map((line) => `${paintBorder('║')} ${line} ${paintBorder('║')}`),
      bot
    ].join('\n')

    console.log(output)
  } catch (err) {
    console.log('[PRINT FALLBACK]', formatJidDisplay(m?.sender), String(m?.body || '').slice(0, 80), err?.message || '')
  }
}

export default printLog