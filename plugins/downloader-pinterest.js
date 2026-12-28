import https from 'node:https'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'

const getInitialAuth = () => {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'id.pinterest.com',
      path: '/',
      method: 'GET',
      headers: {
        'User-Agent': UA
      },
      timeout: 20000
    }
    const req = https.get(options, (res) => {
      res.resume()
      const cookies = res.headers['set-cookie']
      if (cookies) {
        const csrfCookie = cookies.find((c) => c.startsWith('csrftoken='))
        const pinterestSessCookie = cookies.find((c) =>
          c.startsWith('_pinterest_sess=')
        )
        if (csrfCookie && pinterestSessCookie) {
          const csrftoken = csrfCookie.split(';')[0].split('=')[1]
          const sess = pinterestSessCookie.split(';')[0]
          resolve({
            csrftoken,
            cookieHeader: `csrftoken=${csrftoken}; ${sess}`
          })
          return
        }
      }
      reject(new Error('Gagal mendapatkan CSRF token atau session cookie.'))
    })
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('Timeout saat mengambil cookie Pinterest.'))
    })
    req.on('error', (e) => reject(e))
  })
}

const searchPinterestAPI = async (query, limit = 2) => {
  const { csrftoken, cookieHeader } = await getInitialAuth()
  const results = []
  let bookmark = null
  let keepFetching = true

  while (keepFetching && results.length < limit) {
    const postData = {
      options: {
        query,
        scope: 'pins',
        bookmarks: bookmark ? [bookmark] : []
      },
      context: {}
    }
    const sourceUrl = `/search/pins/?q=${encodeURIComponent(query)}`
    const dataString = `source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify(postData))}`

    const options = {
      hostname: 'id.pinterest.com',
      path: '/resource/BaseSearchResource/get/',
      method: 'POST',
      headers: {
        Accept: 'application/json, text/javascript, */*, q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': UA,
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRFToken': csrftoken,
        'X-Pinterest-Source-Url': sourceUrl,
        Cookie: cookieHeader
      },
      timeout: 25000
    }

    const responseBody = await new Promise((resolve, reject) => {
      const req = https.request(options, (res) => {
        let body = ''
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`Pinterest HTTP ${res.statusCode}`))
            return
          }
          resolve(body)
        })
      })
      req.on('timeout', () => {
        req.destroy()
        reject(new Error('Timeout saat mencari pin di Pinterest.'))
      })
      req.on('error', (e) => reject(e))
      req.write(dataString)
      req.end()
    })

    const jsonResponse = JSON.parse(responseBody)
    const pins = jsonResponse?.resource_response?.data?.results
    if (Array.isArray(pins) && pins.length > 0) {
      for (const pin of pins) {
        const imgUrl =
          pin?.images?.['736x']?.url ||
          pin?.images?.orig?.url ||
          pin?.images?.['564x']?.url
        if (imgUrl && !results.includes(imgUrl)) results.push(imgUrl)
      }
      bookmark = jsonResponse.resource_response.bookmark
      if (!bookmark) keepFetching = false
    } else {
      keepFetching = false
    }
  }

  return results.slice(0, limit)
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
  command: ['pin'],
  execute: async (conn, m, { text = '', prefix = '.', command = 'pin' }) => {
    const input = String(text || m?.text || '').trim()

    try {
      if (!input) {
        return m.reply(`Contoh penggunaan:\n*${prefix}${command} kucing, 3*`)
      }

      await safeReact(conn, m, '✨️')

      const parts = input.split(',')
      const query = (parts[0] || '').trim()
      const parsedLimit = parts[1] ? parseInt(parts[1].trim(), 10) : 2
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 10) : 2

      if (!query) {
        throw new Error('Kata kunci pencarian kosong.')
      }

      const res = await searchPinterestAPI(query, limit)
      if (!res.length) throw new Error('Gambar tidak ditemukan.')

      for (let i = 0; i < res.length; i++) {
        const url = res[i]
        const caption = res.length > 1 ? `Pin ${i + 1}/${res.length} — ${query}` : query
        if (typeof m.Image === 'function') {
          await m.Image(url, caption)
        } else {
          await conn.sendMessage(m.chat, { image: url, caption }, { quoted: m })
        }
      }

      await safeReact(conn, m, '✅')
    } catch (e) {
      await safeReact(conn, m, '❌')
      await m.reply(`❌ Error: ${e?.message || e}`)
    }
  }
}