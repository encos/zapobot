import https from 'node:https'

const JAKARTA_TZ = 'Asia/Jakarta'

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 20000
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume()
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => resolve(data))
      }
    )
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('Timeout mengambil data jadwal sholat'))
    })
    req.on('error', reject)
  })
}

function getJakartaParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: JAKARTA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now)

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const readable = new Intl.DateTimeFormat('id-ID', {
    timeZone: JAKARTA_TZ,
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(now)

  return {
    day: map.day || '01',
    month: map.month || '',
    year: map.year || '',
    readable: `${readable.replace(/\./g, ':')} WIB`
  }
}

async function getJadwal(kota = 'jakarta', bulan = '', tahun = '') {
  const base = 'https://jadwalsholat.org/jadwal-sholat/monthly.php'
  const html = await get(base)

  let cityId = '308'
  let cityName = 'Jakarta'
  const input = String(kota || 'jakarta').trim().toLowerCase()

  const optRe = /<option\s+value="(\d+)"[^>]*>([^<]+)<\/option>/gi
  let match
  while ((match = optRe.exec(html)) !== null) {
    const id = match[1]
    const name = match[2].trim()
    const lowerName = name.toLowerCase()
    if (id === input || lowerName === input || lowerName.includes(input)) {
      cityId = id
      cityName = name
      if (lowerName === input) break
    }
  }

  const params = new URLSearchParams({ id: cityId })
  if (bulan) params.set('m', String(bulan))
  if (tahun) params.set('y', String(tahun))

  const resHtml = await get(`${base}?${params.toString()}`)

  const periodeMatch = resHtml.match(/<h2 class="h2_edit">([^<]+)<\/h2>/i)
  const periode = periodeMatch ? periodeMatch[1].trim() : ''

  const schedule = []
  const rowRe = /<tr class="table_(?:light|dark|highlight)"[^>]*>([\s\S]*?)<\/tr>/gi
  let rMatch
  while ((rMatch = rowRe.exec(resHtml)) !== null) {
    const tds = []
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi
    let tdMatch
    while ((tdMatch = tdRe.exec(rMatch[1])) !== null) {
      tds.push(tdMatch[1].replace(/<[^>]+>/g, '').trim())
    }
    if (tds.length >= 9) {
      schedule.push({
        tanggal: tds[0].padStart(2, '0'),
        imsak: tds[1],
        subuh: tds[2],
        terbit: tds[3],
        dhuha: tds[4],
        dzuhur: tds[5],
        ashar: tds[6],
        maghrib: tds[7],
        isya: tds[8]
      })
    }
  }

  const jkt = getJakartaParts()
  const today = schedule.find((s) => s.tanggal === jkt.day) || schedule[0] || null

  return {
    status: Boolean(today),
    kota: cityName,
    kotaId: cityId,
    periode,
    waktuWib: jkt.readable,
    today
  }
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

export default {
  command: ['jadwalsholat'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'jadwalsholat' }) => {
    const kota = String(text || '').trim() || 'jakarta'

    await safeReact(m, '⏳')

    try {
      const jadwal = await getJadwal(kota)

      if (!jadwal.today) {
        await safeReact(m, '❌')
        return m.reply(
          `Maaf, jadwal sholat untuk wilayah *${kota}* tidak ditemukan. Coba gunakan nama kota besar lainnya atau cek format *${prefix + command} jakarta*.`
        )
      }

      const caption =
        `🕌 *JADWAL SHOLAT HARIAN*\n\n` +
        `📍 *Wilayah*: ${jadwal.kota}\n` +
        `🗓️ *Periode*: ${jadwal.periode || '-'}\n` +
        `🕒 *Waktu*: ${jadwal.waktuWib}\n\n` +
        `*Imsak*: ${jadwal.today.imsak}\n` +
        `*Subuh*: ${jadwal.today.subuh}\n` +
        `*Terbit*: ${jadwal.today.terbit}\n` +
        `*Dhuha*: ${jadwal.today.dhuha}\n` +
        `*Dzuhur*: ${jadwal.today.dzuhur}\n` +
        `*Ashar*: ${jadwal.today.ashar}\n` +
        `*Maghrib*: ${jadwal.today.maghrib}\n` +
        `*Isya*: ${jadwal.today.isya}\n\n` +
        `_Sumber: jadwalsholat.org_`

      await m.reply(caption)
      await safeReact(m, '✅')
    } catch (e) {
      await safeReact(m, '❌')
      console.error('[JADWALSHOLAT ERR]', e)
      await m.reply(
        `*Terjadi Kesalahan!*\n\nGagal mengambil data. Server jadwalsholat mungkin sedang down atau format kota tidak valid.\n_Error: ${e?.message || String(e)}_`
      )
    }
  }
}