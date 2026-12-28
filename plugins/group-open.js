export default {
  command: ['open'],
  group: true,
  admin: true,
  botAdmin: true,
  execute: async (conn, m) => {
    await conn.groupSettingUpdate(m.chat, 'not_announcement')
    return m.reply('Grup telah dibuka. Semua anggota sekarang dapat mengirim pesan.')
  }
}