export default {
  command: ['close'],
  group: true,
  admin: true,
  botAdmin: true,
  execute: async (conn, m) => {
    await conn.groupSettingUpdate(m.chat, 'announcement')
    return m.reply('Grup telah ditutup. Hanya admin yang dapat mengirim pesan.')
  }
}