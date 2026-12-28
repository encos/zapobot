import util from 'node:util'

export default {
  command: ['=>'],
  owner: true,
  execute: async (conn, m, ctx) => {
    const code = String(ctx?.text || '').trim()
    if (!code) {
      return m.reply('Masukkan ekspresi JS. Contoh: .eval 1 + 1')
    }

    const hasTopLevelStmt =
      /\b(const|let|var|if|for|while|switch|try|throw|function|class)\b/.test(code) &&
      !code.includes('=>')
    const body = code.includes('return') || hasTopLevelStmt ? code : `return (${code})`

    try {
      const fn = new Function(
        'conn',
        'sock',
        'm',
        'ctx',
        `return (async () => { ${body} })()`
      )
      const result = await fn(conn, conn, m, ctx)
      const formatted =
        typeof result === 'string'
          ? result
          : util.inspect(result, { depth: 2, maxArrayLength: 50 })

      await m.reply(formatted.slice(0, 3800) || 'undefined')
    } catch (err) {
      const formattedErr = util.inspect(err, { depth: 1 })
      await m.reply(formattedErr.slice(0, 3800))
    }
  }
}