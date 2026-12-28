export const config = {
  botName: 'ZapoBot',
  prefix: /^[./#!]/,
  owners: ['16312176248'],
  pairingPhone: '6282383924255',
  pairingDelayMs: 2000,
  reconnectDelayMs: 3500,
  maxReconnectDelayMs: 60000,
  sessionId: 'bot',
  sessionDir: './session',
  pluginDir: './plugins',
  backupDir: './backups',
  sqliteOptions: {},
  sticker: {
    packname: 'ZapoBot',
    author: 'Ncos'
  }
}

export default config