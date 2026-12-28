import { fileURLToPath } from 'url'
import path from 'path'
import fs from 'fs'
import util from 'util'
import crypto from 'node:crypto'
import chalk from 'chalk'
import { fileTypeFromBuffer } from 'file-type'

import {
    proto,
    isGroupJid,
    isLidJid,
    isUserJid,
    isNewsletterJid,
    toUserJid,
    normalizeRecipientJid,
    splitJid,
    WA_BROWSERS,
    WA_DISCONNECT_REASONS,
} from 'zapo-js'

import { imageToWebp, videoToWebp, writeExifImg, writeExifVid } from '../lib/exif.js'
import { toAudio, toPTT, toVideo } from './converter.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TMP_DIR = path.join(__dirname, '../tmp/simple')
const TMP_MAX_AGE_MS = 60 * 60 * 1000
const TMP_CLEANUP_INTERVAL_MS = 15 * 60 * 1000

export const S_WHATSAPP_NET = 's.whatsapp.net'
export const WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60
export {
    proto,
    isGroupJid,
    isLidJid,
    isUserJid,
    isNewsletterJid,
    toUserJid,
    normalizeRecipientJid,
    splitJid,
    WA_BROWSERS,
    WA_DISCONNECT_REASONS,
}

export const MessageType = {
    text: 'conversation',
    image: 'imageMessage',
    video: 'videoMessage',
    audio: 'audioMessage',
    sticker: 'stickerMessage',
    document: 'documentMessage',
    location: 'locationMessage',
    contact: 'contactMessage',
    contactsArray: 'contactsArrayMessage',
    liveLocation: 'liveLocationMessage',
    product: 'productMessage',
    order: 'orderMessage',
    list: 'listMessage',
    buttons: 'buttonsMessage',
    template: 'templateMessage',
    react: 'reactionMessage',
    edit: 'protocolMessage',
    extendedText: 'extendedTextMessage',
}

export const DisconnectReason = WA_DISCONNECT_REASONS
export const Browsers = WA_BROWSERS
export const WAMessageStubType = proto.WebMessageInfo?.StubType || {}
export const makeInMemoryStore = () => ({
    bindFromEventBus() {},
    bindToEventEmitter() {},
    toJSON() {
        return {}
    },
    fromJSON() {},
})
export const makeCacheableSignalKeyStore = (keys) => keys

const WMI = proto.WebMessageInfo
const MSG = proto.Message
const ZAPO_ID_RE = /^3EB0[0-9A-F]{18}$/i

// Pembersih berkala file sementara > 1 jam di tmp/simple
export async function cleanupTempDir(maxAgeMs = TMP_MAX_AGE_MS) {
    try {
        const entries = await fs.promises.readdir(TMP_DIR, { withFileTypes: true })
        const cutoff = Date.now() - maxAgeMs

        await Promise.all(
            entries.map(async (entry) => {
                const fullPath = path.join(TMP_DIR, entry.name)
                try {
                    const stat = await fs.promises.lstat(fullPath)
                    const ageRef = stat.mtimeMs || stat.birthtimeMs || 0
                    if (ageRef > 0 && ageRef < cutoff) {
                        await fs.promises.rm(fullPath, { recursive: true, force: true })
                    }
                } catch (err) {
                    if (err?.code !== 'ENOENT') {
                        // Abaikan file yang sedang diakses proses lain
                    }
                }
            })
        )
    } catch (err) {
        if (err?.code !== 'ENOENT') {
            // Direktori belum ada atau tidak dapat dibaca
        }
    }
}

function startTempCleanupScheduler() {
    const g = globalThis
    if (g.__simpleTmpCleanupTimer) return

    cleanupTempDir().catch(() => {})
    const timer = setInterval(() => {
        cleanupTempDir().catch(() => {})
    }, TMP_CLEANUP_INTERVAL_MS)

    if (typeof timer.unref === 'function') {
        timer.unref()
    }
    g.__simpleTmpCleanupTimer = timer
}

// Lazy importers untuk modul berat agar hemat startup & memori
let _jimpRead = null
async function readJimp(input) {
    if (!_jimpRead) {
        const mod = await import('jimp')
        _jimpRead = mod.Jimp?.read || mod.default?.read
    }
    return _jimpRead(input)
}

let _parsePhone = null
async function formatPhoneIntl(digits) {
    const clean = String(digits || '').replace(/[^0-9]/g, '')
    if (!clean) return ''
    try {
        if (!_parsePhone) {
            const mod = await import('awesome-phonenumber')
            _parsePhone = mod.parsePhoneNumber
        }
        const pn = _parsePhone('+' + clean)
        return pn?.valid ? pn.number?.international || '+' + clean : '+' + clean
    } catch {
        return '+' + clean
    }
}

// TTL Map ringan pengganti node-cache
class TtlCache {
    constructor(ttlMs = 24 * 60 * 60 * 1000, maxSize = 10000) {
        this.ttlMs = ttlMs
        this.maxSize = maxSize
        this.map = new Map()
    }
    _prune(key) {
        const entry = this.map.get(key)
        if (!entry) return null
        if (Date.now() > entry.exp) {
            this.map.delete(key)
            return null
        }
        return entry.val
    }
    get(key) {
        return this._prune(key)
    }
    has(key) {
        return this._prune(key) !== null
    }
    set(key, val) {
        if (this.map.size >= this.maxSize) {
            const oldest = this.map.keys().next().value
            if (oldest !== undefined) this.map.delete(oldest)
        }
        this.map.set(key, { val, exp: Date.now() + this.ttlMs })
    }
    keys() {
        const now = Date.now()
        const out = []
        for (const [k, v] of this.map.entries()) {
            if (now > v.exp) this.map.delete(k)
            else out.push(k)
        }
        return out
    }
}

function tmpFilePath(ext = 'bin') {
    const safeExt = String(ext || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin'
    return path.join(TMP_DIR, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${safeExt}`)
}

export function nullish(val) {
    return val === null || val === undefined
}

export function createWebMessageInfo(obj) {
    if (!obj) return obj
    const rawKey = obj.key ? { ...obj.key } : undefined
    const inst = typeof WMI === 'function' ? new WMI(obj) : { ...obj }
    if (rawKey && inst?.key) {
        for (const extra of ['participantAlt', 'remoteJidAlt', 'participantPn', 'remoteJidPn', 'senderPn', 'senderLid']) {
            if (rawKey[extra] !== undefined && inst.key[extra] === undefined) {
                inst.key[extra] = rawKey[extra]
            }
        }
    }
    return inst
}

export function toPlainWebMessageInfo(wmi) {
    if (!wmi) return wmi
    return {
        key: wmi.key || wmi.id,
        message: wmi.message || wmi.msg,
        pushName: wmi.pushName,
        messageTimestamp: wmi.messageTimestamp || wmi.messageTimestampSeconds,
    }
}

if (WMI) {
    if (typeof WMI.create !== 'function') WMI.create = (obj) => createWebMessageInfo(obj)
    if (typeof WMI.fromObject !== 'function') WMI.fromObject = (obj) => createWebMessageInfo(obj)
    if (typeof WMI.toObject !== 'function') {
        WMI.toObject = (obj) => (obj && typeof obj.toJSON === 'function' ? obj.toJSON() : obj)
    }
    if (WMI.prototype && typeof WMI.prototype.toJSON !== 'function') {
        WMI.prototype.toJSON = function toJSON() {
            return toPlainWebMessageInfo(this)
        }
    }
}
if (MSG) {
    if (typeof MSG.fromObject !== 'function') MSG.fromObject = (obj) => createWebMessageInfo(obj)
    if (typeof MSG.create !== 'function') MSG.create = (obj) => createWebMessageInfo(obj)
}

export function generateMessageID() {
    const random = crypto.randomBytes(6).toString('hex')
    return '3EB0' + (Date.now() % 0xffffffff).toString(16).padStart(8, '0') + random.slice(0, 10)
}

export function jidDecode(jid) {
    if (!jid) return null
    const m = String(jid).match(/^(.+)@(.+?)(?::(\d+))?$/)
    if (!m) return null
    return { user: m[1], server: m[2], device: m[3] ? parseInt(m[3], 10) : 0 }
}

export function areJidsSameUser(jid1, jid2) {
    const n1 = String(jid1 || '').split('@')[0].split(':')[0]
    const n2 = String(jid2 || '').split('@')[0].split(':')[0]
    return !!n1 && !!n2 && n1 === n2
}

export function getDevice(id = '') {
    id = String(id || '')
    if (!id) return 'unknown'
    if (/^3A.{18}$/.test(id)) return 'ios'
    if (/^3E.{20}$/.test(id)) return 'web'
    if (/^3F.{18}$/.test(id)) return 'desktop'
    if (/^(.{21}|.{32})$/.test(id)) return 'android'
    return 'unknown'
}

export function getBinaryNodeChild(node, tag) {
    if (!node?.content || !Array.isArray(node.content)) return null
    return node.content.find((c) => c?.tag === tag) || null
}

export function extractMessageContent(content) {
    if (!content) return content
    return content.protocolMessage || content.ephemeralMessage?.message || content
}

export function generateForwardMessageContent(message, forceForward = true) {
    const protoMsg = message?.message || message || {}
    const mtype = Object.keys(protoMsg)[0] || 'conversation'
    const content = protoMsg[mtype] || {}
    if (typeof content === 'string') {
        return {
            extendedTextMessage: {
                text: content,
                contextInfo: {
                    isForwarded: true,
                    ...(forceForward ? { forwardingScore: 1 } : {}),
                },
            },
        }
    }
    const ctx = { ...(content.contextInfo || {}), isForwarded: true }
    if (forceForward) ctx.forwardingScore = (ctx.forwardingScore || 0) + 1
    return { [mtype]: { ...content, contextInfo: ctx } }
}

export function generateWAMessageFromContent(jid, content, options = {}) {
    const cloned = content && typeof content === 'object' ? { ...content } : content
    if (options.quoted && cloned && typeof cloned === 'object') {
        const mtype = Object.keys(cloned)[0]
        if (mtype && cloned[mtype] && typeof cloned[mtype] === 'object') {
            const qKey = options.quoted.key || options.quoted
            const qMsg = options.quoted.message || qKey.message
            cloned[mtype] = {
                ...cloned[mtype],
                contextInfo: {
                    ...(cloned[mtype].contextInfo || {}),
                    stanzaId: qKey.id,
                    participant: qKey.participant || options.quoted.sender || qKey.remoteJid,
                    ...(qMsg ? { quotedMessage: qMsg } : {}),
                },
            }
        }
    }
    return {
        key: { remoteJid: jid, id: generateMessageID(), fromMe: true, participant: options.userJid || undefined },
        message: cloned,
        messageTimestamp: Math.floor(Date.now() / 1000),
    }
}

export async function generateWAMessageContent(content, options = {}) {
    if (content.text != null) return { extendedTextMessage: { text: content.text } }
    if (content.image != null) {
        if (typeof options.upload === 'function') {
            const uploaded = await prepareWAMessageMedia({ image: content.image, mimetype: content.mimetype }, options)
            return { imageMessage: { ...uploaded.imageMessage, caption: content.caption } }
        }
        const media = await resolveMedia(content.image)
        return { imageMessage: { url: media, mimetype: content.mimetype || 'image/jpeg', caption: content.caption } }
    }
    if (content.video != null) {
        if (typeof options.upload === 'function') {
            const uploaded = await prepareWAMessageMedia({ video: content.video, mimetype: content.mimetype }, options)
            return { videoMessage: { ...uploaded.videoMessage, caption: content.caption, gifPlayback: !!content.gifPlayback } }
        }
        const media = await resolveMedia(content.video)
        return { videoMessage: { url: media, mimetype: content.mimetype || 'video/mp4', caption: content.caption } }
    }
    return content
}

export async function generateWAMessage(jid, content, options = {}) {
    const msg = await generateWAMessageContent(content, options)
    return generateWAMessageFromContent(jid, msg, options)
}

export async function prepareWAMessageMedia(content, options = {}) {
    if (typeof options.upload !== 'function') return content
    for (const type of ['image', 'video', 'audio', 'document', 'sticker']) {
        if (content[type] != null) {
            const media = await resolveMedia(content[type])
            const mimetype = content.mimetype || (await inferMimetype(type, media))
            const uploaded = await options.upload({ url: media, mimetype })
            return {
                [`${type}Message`]: {
                    ...uploaded,
                    mimetype,
                    ...(content.fileName ? { fileName: content.fileName } : {}),
                },
            }
        }
    }
    return content
}

export async function downloadContentFromMessage() {
    throw new Error('downloadContentFromMessage tidak didukung langsung tanpa instance conn; gunakan conn.downloadM / conn.downloadContentFromMessage')
}

async function inferMimetype(type, media) {
    if (typeof media === 'string' && /^https?:/i.test(media)) return undefined
    if (media instanceof Uint8Array || Buffer.isBuffer(media)) {
        try {
            const ft = await fileTypeFromBuffer(media)
            if (ft?.mime) return ft.mime
        } catch {}
    }
    const map = {
        image: 'image/jpeg',
        video: 'video/mp4',
        audio: 'audio/mpeg',
        document: 'application/octet-stream',
        sticker: 'image/webp',
    }
    return map[type]
}

export async function resolveMedia(media) {
    if (Buffer.isBuffer(media)) return new Uint8Array(media)
    if (media instanceof Uint8Array || media instanceof ArrayBuffer) {
        return media instanceof ArrayBuffer ? new Uint8Array(media) : media
    }
    if (typeof media === 'string') {
        if (/^data:.*?\/.*?;base64,/i.test(media)) {
            return new Uint8Array(Buffer.from(media.split(',')[1], 'base64'))
        }
        if (/^https?:\/\//i.test(media)) {
            const res = await fetch(media, { signal: AbortSignal.timeout(30000) })
            if (!res.ok) throw new Error(`Failed to fetch media: ${res.status}`)
            return new Uint8Array(await res.arrayBuffer())
        }
        return media
    }
    if (media && typeof media === 'object' && media.url) return resolveMedia(media.url)
    return media
}

export function attach(conn) {
    startTempCleanupScheduler()

    if (!conn.isLid) {
        conn.isLid = new TtlCache(24 * 60 * 60 * 1000, 10000)
    }
    if (!conn._lidMiss) {
        conn._lidMiss = new Set()
    }

    const rememberLidPn = (lidRaw, pnRaw) => {
        if (!lidRaw || !pnRaw) return
        const lid = String(lidRaw).replace(/:\d+@/, '@')
        let pn = String(pnRaw).replace(/:\d+@/, '@')
        if (!pn.includes('@')) pn = `${pn.replace(/[^0-9]/g, '')}@s.whatsapp.net`
        if (lid.endsWith('@lid') && pn.endsWith('@s.whatsapp.net')) {
            conn.isLid.set(lid, pn)
            conn._lidMiss?.delete?.(lid)
        }
    }

    const seedOwnLid = () => {
        try {
            const creds = conn._client?.getCredentials?.() || conn.authState?.creds || {}
            const ownLid = creds.meLid || creds.me?.lid
            const ownJid = creds.meJid || creds.me?.id
            if (ownLid && ownJid) rememberLidPn(ownLid, ownJid)
        } catch {}
    }

    seedOwnLid()

    if (!conn._simpleOfflineResumeBound) {
        conn._simpleOfflineResumeBound = true
        conn._client?.on?.('offline_resume', (ev) => {
            conn.isOfflineResuming = ev?.status === 'resuming'
            if (ev?.status === 'resuming') {
                conn.logger?.info?.(`⏳ Offline resume: ${ev.totalStanzas} pending stanzas, skipping old messages`)
            } else {
                conn.logger?.info?.('✅ Offline resume complete, processing new messages')
            }
        })
    }

    const MEDIA_TYPE_MAP = {
        image: 'imageMessage',
        video: 'videoMessage',
        audio: 'audioMessage',
        document: 'documentMessage',
        sticker: 'stickerMessage',
        ptv: 'videoMessage',
        gif: 'videoMessage',
        ptt: 'audioMessage',
    }

    function wrapMediaSource(m, type) {
        if (!m) return m
        for (const k of Object.keys(m)) {
            if (k.endsWith('Message') && m[k] && typeof m[k] === 'object' && (m[k].url || m[k].directPath || m[k].mediaKey)) {
                if (k === 'lottieStickerMessage') return { stickerMessage: { ...m[k], mimetype: 'image/webp' } }
                return m
            }
        }
        const msgType = type ? String(type).replace(/message$/i, '') : 'image'
        const key =
            MEDIA_TYPE_MAP[msgType.toLowerCase()] ||
            (msgType.toLowerCase() === 'lottiesticker' ? 'stickerMessage' : msgType + 'Message')
        const wrapped = { [key]: m }
        try {
            if (typeof proto.Message === 'function') return new proto.Message(wrapped)
        } catch {}
        return wrapped
    }

    const isPrivacyNack463 = (e) => e?.name === 'MessagePublishNackError' && /error=463/.test(e?.message || '')
    const sendWithPrivacyRetry = async (j, c, o) => {
        try {
            return await conn._client.message.send(j, c, o)
        } catch (e) {
            if (isPrivacyNack463(e)) {
                conn.logger?.warn?.('[zapo] error 463 (privacy token belum siap) — retry dalam 4s')
                await new Promise((r) => setTimeout(r, 4000))
                return await conn._client.message.send(j, c, o)
            }
            throw e
        }
    }

    async function toQuoteRef(q) {
        if (!q) return undefined
        const key = q.key || q
        let message = q.message || key.message

        if (message && typeof message === 'object' && !Array.isArray(message)) {
            const keys = Object.keys(message)
            if (keys.length === 1 && keys[0] === 'lottieStickerMessage') {
                const { contextInfo, ...fields } = message.lottieStickerMessage || {}
                message = { stickerMessage: { ...fields, mimetype: 'image/webp' } }
            }
        }
        return {
            id: key.id,
            ...(key.participant ? { participant: key.participant } : {}),
            ...(key.remoteJid ? { remoteJid: key.remoteJid } : {}),
            ...(message ? { message } : {}),
        }
    }

    async function resolveLidToPn(connInstance, lidJid) {
        try {
            let pn = await connInstance.signalRepository.lidMapping.getPNForLID(lidJid)
            if (!pn || typeof pn !== 'string') {
                connInstance._lidMiss?.add(lidJid)
                return null
            }
            if (pn.includes(':')) pn = pn.split(':')[0]
            if (!pn.endsWith('@s.whatsapp.net')) pn += '@s.whatsapp.net'
            connInstance.isLid.set(lidJid, pn)
            connInstance._lidMiss?.delete(lidJid)
            return pn
        } catch {
            connInstance._lidMiss?.add(lidJid)
            return null
        }
    }

    Object.defineProperties(conn, {
        rejectCall: {
            async value(callId, from) {
                try {
                    if (typeof conn._client?.voip?.rejectCall === 'function') {
                        await conn._client.voip.rejectCall(callId)
                        return
                    }
                    await conn._client.lowlevel.query({
                        tag: 'call',
                        attrs: { to: from, id: callId || generateMessageID() },
                        content: [
                            {
                                tag: 'reject',
                                attrs: {
                                    'call-id': callId,
                                    ...(from ? { 'call-creator': from } : {}),
                                },
                            },
                        ],
                    })
                } catch (e) {
                    conn.logger?.warn?.(`rejectCall gagal: ${e?.message || e}`)
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        decodeJid: {
            value(jid) {
                if (!jid) return jid
                if (/:\d+@/gi.test(jid)) {
                    const decode = jidDecode(jid) || {}
                    return (decode.user && decode.server && `${decode.user}@${decode.server}`) || jid
                }
                return jid
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getLid: {
            async value(jid) {
                jid = conn.decodeJid(jid)
                if (isLidJid(jid)) return jid
                for (const key of conn.isLid.keys()) {
                    if (conn.isLid.get(key) === jid) return key
                }
                return jid
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendSticker: {
            async value(jid, mediaPath, quoted, options = {}) {
                const { data: buff } = await conn.getFile(mediaPath)
                const buffer =
                    options && (options.packname || options.author)
                        ? await writeExifImg(buff, options)
                        : await imageToWebp(buff)
                return conn.sendMessage(jid, { sticker: buffer, mimetype: 'image/webp' }, { quoted, ...options })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        Audio: {
            async value(jid, audio, quoted, ptt = false, options = {}) {
                const { data, mime } = await conn.getFile(audio)
                return conn.sendMessage(
                    jid,
                    { audio: data, mimetype: mime || 'audio/mpeg', ptt, ...options },
                    { quoted, ...options }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        Video: {
            async value(jid, video, caption = '', quoted, options = {}) {
                const { data, mime } = await conn.getFile(video)
                return conn.sendMessage(
                    jid,
                    { video: data, mimetype: mime || 'video/mp4', caption, ...options },
                    { quoted, ...options }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        Image: {
            async value(jid, image, caption = '', quoted, options = {}) {
                const { data, mime } = await conn.getFile(image)
                return conn.sendMessage(
                    jid,
                    { image: data, mimetype: mime || 'image/jpeg', caption, ...options },
                    { quoted, ...options }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        updateBlockStatus: {
            async value(jid, action) {
                if (!jid) return
                return action === 'unblock'
                    ? conn._client.privacy.unblockUser(jid)
                    : conn._client.privacy.blockUser(jid)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupMetadata: {
            async value(jid) {
                const g = await conn._client.group.queryGroupMetadata(jid)
                if (!g) return null
                return {
                    id: g.jid,
                    subject: g.subject || '',
                    owner: g.owner || g.ownerPhoneNumber,
                    desc: g.desc || '',
                    descId: g.descId,
                    restrict: !!g.restrict,
                    announce: !!g.announce,
                    ephemeral: g.ephemeral,
                    size: g.size ?? g.participants?.length,
                    creation: g.creation,
                    participants: (g.participants || []).map((p) => {
                        const rawJid = conn.decodeJid(p.jid || '')
                        const lid = p.lid
                            ? conn.decodeJid(p.lid)
                            : rawJid.endsWith('@lid')
                            ? rawJid
                            : null
                        const pnFromField = p.phoneNumber ? toUserJid(p.phoneNumber) : null
                        if (lid && pnFromField) rememberLidPn(lid, pnFromField)

                        const cachedPn = lid && conn.isLid?.get?.(lid)
                        const id =
                            pnFromField ||
                            (typeof cachedPn === 'string' && cachedPn.endsWith('@s.whatsapp.net') ? cachedPn : null) ||
                            rawJid ||
                            lid

                        return {
                            id,
                            jid: id,
                            lid,
                            phoneNumber: pnFromField || p.phoneNumber || null,
                            admin: p.isAdmin ? 'admin' : p.isSuperAdmin ? 'superadmin' : null,
                            isAdmin: !!(p.isAdmin || p.isSuperAdmin),
                            isSuperAdmin: !!p.isSuperAdmin,
                        }
                    }),
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupFetchAllParticipating: {
            async value() {
                const groups = await conn._client.group.queryAllGroups()
                const out = {}
                for (const g of groups || []) {
                    out[g.jid] = {
                        id: g.jid,
                        subject: g.subject || '',
                        owner: g.owner || g.ownerPhoneNumber,
                        desc: g.desc || '',
                        restrict: !!g.restrict,
                        announce: !!g.announce,
                        participants: (g.participants || []).map((p) => {
                            const rawJid = conn.decodeJid(p.jid || '')
                            const lid = p.lid
                                ? conn.decodeJid(p.lid)
                                : rawJid.endsWith('@lid')
                                ? rawJid
                                : null
                            const pnFromField = p.phoneNumber ? toUserJid(p.phoneNumber) : null
                            if (lid && pnFromField) rememberLidPn(lid, pnFromField)

                            const cachedPn = lid && conn.isLid?.get?.(lid)
                            return (
                                pnFromField ||
                                (typeof cachedPn === 'string' && cachedPn.endsWith('@s.whatsapp.net') ? cachedPn : null) ||
                                rawJid ||
                                lid
                            )
                        }),
                    }
                }
                return out
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupParticipantsUpdate: {
            async value(jid, participants, action) {
                const parts = (Array.isArray(participants) ? participants : [participants]).filter(Boolean)
                if (!parts.length) return []
                switch (action) {
                    case 'add':
                        return conn._client.group.addParticipants(jid, parts)
                    case 'remove':
                        return conn._client.group.removeParticipants(jid, parts)
                    case 'promote':
                        return conn._client.group.promoteParticipants(jid, parts)
                    case 'demote':
                        return conn._client.group.demoteParticipants(jid, parts)
                    default:
                        throw new Error(`Unknown group action: ${action}`)
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupSettingUpdate: {
            async value(jid, setting) {
                if (setting === 'announcement') return conn._client.group.setSetting(jid, 'announcement', true)
                if (setting === 'not_announcement') return conn._client.group.setSetting(jid, 'announcement', false)
                if (setting === 'restrict') return conn._client.group.setSetting(jid, 'restrict', true)
                if (setting === 'not_restrict') return conn._client.group.setSetting(jid, 'restrict', false)
                return conn._client.group.setSetting(jid, setting, true)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupInviteCode: {
            async value(jid) {
                return conn._client.group.queryInviteCode(jid)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupRevokeInvite: {
            async value(jid) {
                return (await conn._client.group.revokeInvite(jid))?.code
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupAcceptInvite: {
            async value(code) {
                return conn._client.group.joinGroupViaInvite(code)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupCreate: {
            async value(subject, participants, options) {
                return conn._client.group.createGroup(subject, participants || [], options)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupLeave: {
            async value(jids) {
                return conn._client.group.leaveGroup(Array.isArray(jids) ? jids : [jids])
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupUpdateSubject: {
            async value(jid, subject) {
                return conn._client.group.setSubject(jid, String(subject))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupUpdateDescription: {
            async value(jid, desc) {
                return conn._client.group.setDescription(jid, desc == null ? null : String(desc))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupToggleEphemeral: {
            async value(jid, ephemeral) {
                return conn._client.group.setEphemeralDuration(
                    jid,
                    typeof ephemeral === 'number' && !isNaN(ephemeral) ? ephemeral : WA_DEFAULT_EPHEMERAL
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupRequestParticipantsList: {
            async value(jid) {
                const requests = await conn._client.group.queryMembershipApprovalRequests(jid)
                return requests.map((r) => ({
                    jid: r.jid,
                    request_method: r.requestMethod,
                    request_time: r.requestTime,
                    requestor: r.requestor,
                    requestor_pn: r.requestorPhone,
                    requestor_username: r.requestorUsername,
                    parent_group_jid: r.parentGroupJid,
                }))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        groupRequestParticipantsUpdate: {
            async value(jid, participants, action) {
                const list = Array.isArray(participants) ? participants : [participants]
                if (action === 'approve') await conn._client.group.approveMembershipRequests(jid, list)
                else if (action === 'reject') await conn._client.group.rejectMembershipRequests(jid, list)
                else throw new Error(`Unknown action: ${action}`)
                return list.map((p) => ({ status: 'success', jid: p }))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        onWhatsApp: {
            async value(jids) {
                const list = (Array.isArray(jids) ? jids : [jids]).map((x) => String(x || ''))
                const resolvedList = await Promise.all(
                    list.map(async (raw) =>
                        raw.endsWith('@lid') ? (await conn.getJidAsync(raw).catch(() => raw)) || raw : raw
                    )
                )
                const pnQueries = resolvedList.filter((j) => j && !j.endsWith('@lid'))
                const syncMap = new Map()
                if (pnQueries.length) {
                    try {
                        const batch = await conn._client.profile.getLidsByPhoneNumbers(pnQueries)
                        for (const r of batch || []) {
                            if (r?.lidJid && r?.phoneJid) rememberLidPn(r.lidJid, r.phoneJid)
                            const key = String(r?.queriedJid || r?.phoneJid || '').split('@')[0]
                            if (key) syncMap.set(key, !!(r?.exists || r?.lidJid))
                        }
                    } catch {}
                }
                return Promise.all(
                    resolvedList.map(async (resolved) => {
                        const key = resolved.split('@')[0]
                        if (syncMap.has(key)) return { jid: resolved, exists: syncMap.get(key) }
                        let exists = false
                        try {
                            const profiles = await conn._client.profile.getProfiles([resolved])
                            exists = (profiles || []).length > 0
                        } catch {
                            exists = false
                        }
                        return { jid: resolved, exists }
                    })
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        _contactName: {
            async value(jid = '') {
                try {
                    const contacts = conn._store?.session?.(conn._sessionId)?.contacts
                    if (!contacts?.getByJid) return undefined
                    const rec = await contacts.getByJid(String(jid))
                    return (rec && (rec.displayName || rec.pushName)) || undefined
                } catch {
                    return undefined
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendReadReceipt: {
            async value(jid, participant, ids) {
                await conn._client.message.sendReceipt(jid, ids, participant ? { participant } : {})
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        chatModify: {
            async value(mods, jid) {
                if (mods?.delete) await conn._client.chat.deleteChat(jid)
                else if (mods?.clear) await conn._client.chat.clearChat(jid)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        fetchBlocklist: {
            async value() {
                const result = await conn._client.privacy.getBlocklist()
                const jids = result?.jids || []
                return Promise.all(
                    jids.map(async (jid) => {
                        const resolved = conn.getJid(jid)
                        if (resolved && !String(resolved).endsWith('@lid')) return resolved
                        const asyncResolved = await conn.getJidAsync(jid).catch(() => null)
                        return asyncResolved && !String(asyncResolved).endsWith('@lid') ? asyncResolved : jid
                    })
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        fetchStatus: {
            async value(jid) {
                const result = await conn._client.profile.getStatus(jid)
                return { status: result?.status || '', setAt: result?.setAt }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        forwardMessage: {
            async value(jid, message, forceForward = false) {
                return conn.copyNForward(jid, message, forceForward)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendPresenceUpdate: {
            async value(type, jid) {
                if (jid && ['composing', 'recording', 'paused'].includes(type)) {
                    await conn._client.presence.sendChatstate(jid, { state: type })
                } else {
                    await conn._client.presence.send(['online', 'available'].includes(type) ? 'available' : 'unavailable')
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        query: {
            async value(node) {
                if (node?.attrs?.xmlns === 'w:profile:picture' && node.attrs.type === 'set') {
                    const pic = getBinaryNodeChild(node, 'picture')
                    const bytes = pic?.content
                    if (bytes) {
                        return conn._client.profile.setProfilePicture(
                            bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
                            node.attrs.target || undefined
                        )
                    }
                    return undefined
                }
                return conn._client.lowlevel.query(node)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        waUploadToServer: {
            async value(content) {
                const type = content?.mimetype?.startsWith('video')
                    ? 'video'
                    : content?.mimetype?.startsWith('audio')
                    ? 'audio'
                    : content?.mimetype?.includes('webp')
                    ? 'sticker'
                    : 'image'
                const media = await resolveMedia(content)
                const result = await conn._client.message.upload(media, { type, mimetype: content?.mimetype })
                return {
                    url: result.url,
                    directPath: result.directPath,
                    mediaKey: result.mediaKey,
                    fileSha256: result.fileSha256,
                    fileEncSha256: result.fileEncSha256,
                    fileLength: result.fileLength,
                    mediaKeyTimestamp: result.mediaKeyTimestamp,
                    mimetype: content.mimetype,
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        downloadM: {
            async value(m, type, saveToFile) {
                if (!m || !(m.url || m.directPath || m.mediaKey)) return Buffer.alloc(0)
                try {
                    const wrapper = wrapMediaSource(m, type || m.mtype)
                    const bytes = await conn._client.message.downloadBytes(wrapper)
                    const buffer = Buffer.from(bytes)
                    if (saveToFile) {
                        const ft = await fileTypeFromBuffer(buffer)
                        await fs.promises.mkdir(TMP_DIR, { recursive: true })
                        const filename = tmpFilePath(ft?.ext || 'bin')
                        await fs.promises.writeFile(filename, buffer)
                        return filename
                    }
                    return buffer
                } catch {
                    return Buffer.alloc(0)
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        downloadContentFromMessage: {
            get() {
                return conn.downloadM
            },
            configurable: true,
        },

        prepareMessageFromContent: {
            async value(jid, content, options) {
                return generateWAMessageFromContent(jid, content, options)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        relayWAMessage: {
            async value(message, options = {}) {
                return conn.relayMessage(
                    message.key?.remoteJid || message.remoteJid,
                    message.message || message,
                    { ...options, messageId: message.key?.id || options.messageId }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendMessage: {
            async value(jid, content, options = {}) {
                jid = conn.decodeJid(jid)

                if (global.timestamp?.connect) {
                    const uptime = Date.now() - Number(global.timestamp.connect)
                    if (uptime < 5 * 60 * 1000) {
                        conn.startupSpamCheck = conn.startupSpamCheck || {
                            count: 0,
                            lastTime: Date.now(),
                            cooldownEnds: 0,
                        }
                        const now = Date.now()
                        if (now < conn.startupSpamCheck.cooldownEnds) return {}
                        if (now - conn.startupSpamCheck.lastTime > 1000) {
                            conn.startupSpamCheck.count = 0
                            conn.startupSpamCheck.lastTime = now
                        }
                        conn.startupSpamCheck.count++
                        if (conn.startupSpamCheck.count > 5) {
                            conn.startupSpamCheck.cooldownEnds = now + 5 * 60 * 1000
                            console.log(chalk.red('[SPAM DETECTED] Terlalu banyak pesan saat startup! Mengaktifkan cooldown'))
                            return {}
                        }
                    }
                }

                let mentionJids = [
                    ...(options.mentions || []),
                    ...(content?.mentions || []),
                    ...(typeof content === 'string'
                        ? conn.parseMention(content)
                        : content?.text
                        ? conn.parseMention(content.text)
                        : content?.caption
                        ? conn.parseMention(content.caption)
                        : []),
                ]
                mentionJids = [...new Set(mentionJids.map((j) => conn.toMentionJid(j)).filter(Boolean))]

                const sendOpts = {
                    ...(options.id ? { id: options.id } : {}),
                    ...(options.quoted ? { quote: await toQuoteRef(options.quoted) } : {}),
                    ...(options.expirationSeconds != null ? { expirationSeconds: options.expirationSeconds } : {}),
                    ...(options.ephemeralExpiration != null ? { expirationSeconds: options.ephemeralExpiration } : {}),
                    ...(options.edit ? { editKey: options.edit } : {}),
                    ...(mentionJids.length ? { mentions: mentionJids } : {}),
                }
                const rawMentionCtx = mentionJids.length ? { contextInfo: { mentionedJid: mentionJids } } : {}

                let zapContent
                let sendOpts2 = sendOpts
                const normText = (t) => (typeof t === 'string' ? conn.normalizeMentionText(t) : t ?? '')

                if (typeof content === 'string') {
                    zapContent = mentionJids.length ? { type: 'text', text: normText(content) } : normText(content)
                } else if (content?.edit != null && content?.text != null) {
                    zapContent = { type: 'text', text: normText(String(content.text)) }
                    sendOpts2 = { ...sendOpts2, editKey: content.edit }
                } else if (content?.text != null) {
                    zapContent = { type: 'text', text: normText(String(content.text)) }
                } else if (content?.image != null) {
                    const media = await resolveMedia(content.image)
                    zapContent = {
                        type: 'image',
                        media,
                        mimetype: content.mimetype || (await inferMimetype('image', media)),
                        ...(content.caption != null ? { caption: normText(content.caption) } : {}),
                    }
                } else if (content?.video != null) {
                    const media = await resolveMedia(content.video)
                    zapContent = {
                        type: 'video',
                        media,
                        mimetype: content.mimetype || (await inferMimetype('video', media)),
                        ...(content.caption != null ? { caption: normText(content.caption) } : {}),
                        ...(content.gifPlayback ? { gifPlayback: true } : {}),
                        ...(content.ptv ? { ptv: true } : {}),
                    }
                } else if (content?.audio != null) {
                    const media = await resolveMedia(content.audio)
                    zapContent = {
                        type: 'audio',
                        media,
                        mimetype: content.mimetype || (await inferMimetype('audio', media)),
                        ...(content.ptt ? { ptt: true } : {}),
                        ...(content.seconds != null ? { seconds: content.seconds } : {}),
                    }
                } else if (content?.document != null) {
                    const media = await resolveMedia(content.document)
                    zapContent = {
                        type: 'document',
                        media,
                        mimetype: content.mimetype || (await inferMimetype('document', media)),
                        ...(content.fileName ? { fileName: content.fileName } : {}),
                        ...(content.caption != null ? { caption: normText(content.caption) } : {}),
                    }
                } else if (content?.sticker != null) {
                    const media = await resolveMedia(content.sticker)
                    zapContent = { type: 'sticker', media, mimetype: content.mimetype || 'image/webp' }
                } else if (content?.react != null) {
                    zapContent = { type: 'reaction', emoji: content.react.text || '', target: content.react.key }
                } else if (content?.delete != null) {
                    zapContent = { type: 'revoke', target: content.delete }
                } else if (content?.poll != null) {
                    zapContent = {
                        type: 'poll',
                        name: content.poll.name,
                        options: content.poll.values,
                        selectableCount: content.poll.selectableCount || 1,
                    }
                } else if (content?.location != null) {
                    zapContent = {
                        locationMessage: {
                            degreesLatitude: content.location.degreesLatitude,
                            degreesLongitude: content.location.degreesLongitude,
                            ...(content.location.name ? { name: content.location.name } : {}),
                            ...(content.location.address ? { address: content.location.address } : {}),
                            ...(content.location.jpegThumbnail ? { jpegThumbnail: content.location.jpegThumbnail } : {}),
                            ...rawMentionCtx,
                        },
                    }
                } else if (content?.contacts != null) {
                    const list = (content.contacts.contacts || []).map((c) => ({
                        displayName: c.displayName,
                        vcard: c.vcard,
                    }))
                    zapContent =
                        list.length === 1
                            ? { contactMessage: { displayName: list[0].displayName, vcard: list[0].vcard, ...rawMentionCtx } }
                            : {
                                  contactsArrayMessage: {
                                      displayName: content.contacts.displayName || `${list.length} contacts`,
                                      contacts: list,
                                      ...rawMentionCtx,
                                  },
                              }
                } else if (content?.forward != null) {
                    const f = content.forward
                    const fmsg = f?.message || f || {}
                    const fmtype = Object.keys(fmsg)[0] || 'conversation'
                    const fcontent = fmsg[fmtype] || {}
                    const text =
                        typeof fcontent === 'string'
                            ? fcontent
                            : fcontent.text || fcontent.caption || fmsg.conversation || ''
                    zapContent = { type: 'text', text: normText(String(text || '')) }
                    sendOpts2 = { ...sendOpts2, forward: true }
                } else if (content?.conversation != null) {
                    const txt = normText(String(content.conversation))
                    zapContent = mentionJids.length ? { type: 'text', text: txt } : txt
                } else if (content && typeof content === 'object') {
                    zapContent = content
                } else {
                    zapContent = String(content ?? '')
                }

                const result = await sendWithPrivacyRetry(jid, zapContent, sendOpts2)
                return { key: { remoteJid: jid, id: result?.id, fromMe: true }, ...(result || {}) }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        relayMessage: {
            async value(jid, message, options = {}) {
                jid = conn.decodeJid(jid)
                const result = await sendWithPrivacyRetry(jid, message, {
                    ...(options.messageId ? { id: options.messageId } : {}),
                    ...(options.additionalAttributes ? { additionalAttributes: options.additionalAttributes } : {}),
                })
                return { key: { remoteJid: jid, id: result?.id, fromMe: true } }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        signalRepository: {
            value: {
                lidMapping: {
                    getPNForLID: async (lidJid) => {
                        if (!lidJid) return null
                        try {
                            const creds = conn._client.getCredentials()
                            if (creds?.meLid && jidDecode(creds.meLid)?.user === jidDecode(String(lidJid))?.user) {
                                return toUserJid(creds.meJid)
                            }
                            const cached = conn.isLid?.get?.(String(lidJid))
                            if (typeof cached === 'string' && cached.endsWith('@s.whatsapp.net')) return cached
                            const contact = await conn._store
                                ?.session?.(conn._sessionId)
                                ?.contacts?.getByJid?.(String(lidJid))
                            if (contact?.phoneNumber && String(contact.phoneNumber).endsWith('@s.whatsapp.net')) {
                                return contact.phoneNumber
                            }
                            return null
                        } catch {
                            return null
                        }
                    },
                },
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getJid: {
            value(sender) {
                if (!sender) return sender
                const jid = conn.decodeJid(sender)
                if (typeof jid !== 'string') return String(sender || '')
                if (!jid.endsWith('@lid')) return jid
                if (conn.isLid?.has(jid)) {
                    const cached = conn.isLid.get(jid)
                    if (typeof cached === 'string' && cached.endsWith('@s.whatsapp.net')) return cached
                }
                if (!conn._lidMiss?.has(jid)) {
                    resolveLidToPn(conn, jid).catch(() => {})
                }
                for (const chat of Object.values(conn.chats || {})) {
                    if (!chat?.metadata?.participants) continue
                    const participant = chat.metadata.participants.find(
                        (p) =>
                            p.lid === jid ||
                            p.id === jid ||
                            p.jid === jid ||
                            (p.phoneNumber && jid === conn.decodeJid(p.phoneNumber))
                    )
                    if (participant) {
                        let resolved =
                            participant.phoneNumber ||
                            (participant.jid && !participant.jid.endsWith('@lid') ? participant.jid : null) ||
                            (participant.id && !participant.id.endsWith('@lid') ? participant.id : null) ||
                            (participant.lid && conn.isLid.get(participant.lid))
                        if (typeof resolved !== 'string') continue
                        if (resolved.includes(':')) resolved = resolved.split(':')[0]
                        if (!resolved.endsWith('@s.whatsapp.net')) resolved += '@s.whatsapp.net'
                        conn.isLid.set(jid, resolved)
                        return resolved
                    }
                }
                return jid
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getJidAsync: {
            async value(jid, hintChat) {
                if (!jid) return jid
                const s = conn.decodeJid(String(jid))
                if (!s.endsWith('@lid')) return s
                const resolved = conn.getJid(s)
                if (resolved && !String(resolved).endsWith('@lid')) return resolved
                const pn = await resolveLidToPn(conn, s)
                if (pn) return pn
                if (hintChat) {
                    try {
                        const meta = await conn.groupMetadata(hintChat).catch(() => null)
                        const p = meta?.participants?.find((x) => x.lid === s || x.jid === s || x.id === s)
                        const candidate = p?.phoneNumber || p?.id || p?.jid
                        if (candidate && !String(candidate).endsWith('@lid')) {
                            rememberLidPn(s, candidate)
                            return toUserJid(candidate)
                        }
                    } catch {}
                }
                return s
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        logger: {
            value: {
                ...conn.logger,
                info(...args) {
                    console.log(
                        chalk.bold.rgb(57, 183, 16)(`INFO [${chalk.rgb(255, 255, 255)(new Date().toISOString())}]:`),
                        chalk.cyan(util.format(...args))
                    )
                },
                error(...args) {
                    console.log(
                        chalk.bold.rgb(247, 38, 33)(`ERROR [${chalk.rgb(255, 255, 255)(new Date().toISOString())}]:`),
                        chalk.rgb(255, 38, 0)(util.format(...args))
                    )
                },
                warn(...args) {
                    console.log(
                        chalk.bold.rgb(239, 225, 3)(`WARNING [${chalk.rgb(255, 255, 255)(new Date().toISOString())}]:`),
                        chalk.hex('#FFA500')(util.format(...args))
                    )
                },
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        waitEvent: {
            value(eventName, is = () => true, maxTries = 25) {
                return new Promise((resolve, reject) => {
                    let tries = 0
                    const on = (...args) => {
                        if (++tries > maxTries) {
                            conn.ev.off(eventName, on)
                            reject(new Error('Max tries reached'))
                        } else if (is(...args)) {
                            conn.ev.off(eventName, on)
                            resolve(...args)
                        }
                    }
                    conn.ev.on(eventName, on)
                })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        delay: {
            value(ms) {
                return new Promise((resolve) => setTimeout(resolve, ms))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        filter: {
            value(text) {
                if (typeof text !== 'string') return ''
                const mati = ['q', 'w', 'r', 't', 'y', 'p', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'z', 'x', 'c', 'v', 'b', 'n', 'm']
                if (/[aiueo][aiueo]([qwrtypsdfghjklzxcvbnm])?$/i.test(text)) return text.substring(text.length - 1)
                const res = Array.from(text).filter((v) => mati.includes(v))
                let resu = res[res.length - 1]
                for (const huruf of mati) {
                    if (text.endsWith(huruf)) resu = res[res.length - 2]
                }
                const misah = text.split(resu)
                return (resu || '') + (misah[misah.length - 1] || '')
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        msToDate: {
            value(ms) {
                const days = Math.floor(ms / 86400000)
                const hours = Math.floor((ms % 86400000) / 3600000)
                const minutes = Math.floor((ms % 3600000) / 60000)
                return `${days} Hari ${hours} Jam ${minutes} Menit`
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        rand: {
            async value(isi) {
                return Array.isArray(isi) && isi.length ? isi[Math.floor(Math.random() * isi.length)] : null
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        resize: {
            async value(buffer, uk1, uk2) {
                const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
                const img = await readJimp(input)
                const w = Number(uk1) || img.width
                const h = Number(uk2) || img.height
                const out = await img.resize({ w, h }).getBuffer('image/jpeg')
                return Buffer.isBuffer(out) ? out : Buffer.from(out)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendMedia: {
            async value(jid, mediaPath, quoted, options = {}) {
                const { mime, data } = await conn.getFile(mediaPath)
                const safeMime = mime || 'application/octet-stream'
                const messageType = safeMime.split('/')[0] || 'document'
                const pase = messageType.replace('application', 'document') || 'document'
                return conn.sendMessage(jid, { [`${pase}`]: data, mimetype: safeMime, ...options }, { quoted })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getFile: {
            async value(PATH, returnAsFilename) {
                let res, filename
                const data = Buffer.isBuffer(PATH)
                    ? PATH
                    : /^data:.*?\/.*?;base64,/i.test(PATH)
                    ? Buffer.from(PATH.split(',')[1], 'base64')
                    : /^https?:\/\//.test(PATH)
                    ? Buffer.from(await (res = await fetch(PATH, { signal: AbortSignal.timeout(30000) })).arrayBuffer())
                    : typeof PATH === 'string' && fs.existsSync(PATH)
                    ? ((filename = PATH), await fs.promises.readFile(PATH))
                    : typeof PATH === 'string' && /^[A-Za-z0-9+/=]{32,}$/.test(PATH)
                    ? Buffer.from(PATH, 'base64')
                    : Buffer.alloc(0)

                if (!Buffer.isBuffer(data) || !data.length) {
                    throw new Error(`Media tidak ditemukan atau tidak valid: ${typeof PATH === 'string' ? PATH.slice(0, 80) : typeof PATH}`)
                }
                const type = (await fileTypeFromBuffer(data)) || { mime: 'application/octet-stream', ext: 'bin' }
                if (data && returnAsFilename && !filename) {
                    await fs.promises.mkdir(TMP_DIR, { recursive: true })
                    filename = tmpFilePath(type.ext)
                    await fs.promises.writeFile(filename, data)
                }
                return { res, filename, ...type, data }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getBusinessProfile: {
            async value(jid) {
                try {
                    const result = await conn._client?.business?.getBusinessProfile?.([jid])
                    const p = result?.[0]
                    if (!p) return null
                    return {
                        wid: p.jid || '',
                        website: p.websites?.[0]?.url || '',
                        email: p.email || '',
                        category: (p.categories || []).map((c) => c.name).join(', '),
                        address: p.address || '',
                        business_hours: { timezone: p.businessHours?.timezone || '' },
                        description: p.description || '',
                    }
                } catch {
                    return null
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendFile: {
            async value(jid, mediaPath, filename = '', caption = '', quoted, ptt = false, options = {}) {
                const opts = { ...options }
                const type = await conn.getFile(mediaPath, true)
                let { res, data: file, filename: pathFile } = type
                if (res && res.status !== 200) {
                    try {
                        throw { json: JSON.parse(file.toString()) }
                    } catch (e) {
                        if (e?.json) throw e.json
                    }
                }
                const opt = { filename }
                if (quoted) opt.quoted = quoted
                const chat = global.db?.data?.chats?.[jid] || {}
                if (chat.useDocument) opts.asDocument = true

                let mtype = ''
                const mimetype = type.mime || 'application/octet-stream'
                const isGif = /gif/i.test(mimetype)
                if (/webp/.test(mimetype)) mtype = 'sticker'
                else if (isGif && !opts.asDocument) mtype = 'video'
                else if (/image/.test(mimetype) && !opts.asDocument) mtype = 'image'
                else if (/video/.test(mimetype) && !opts.asDocument) mtype = 'video'
                else if (/audio/.test(mimetype)) {
                    const convert = await (ptt ? toPTT : toAudio)(file, type.ext || 'mp3')
                    file = convert.data
                    pathFile = convert.filename
                    mtype = 'audio'
                } else {
                    mtype = 'document'
                }

                return conn.sendMessage(
                    jid,
                    {
                        ...opts,
                        fileName: filename || opts.fileName,
                        caption,
                        ptt,
                        ...(isGif && !opts.asDocument ? { gifPlayback: true } : {}),
                        [mtype]: pathFile || file,
                        mimetype: mtype === 'audio' ? 'audio/ogg; codecs=opus' : mimetype,
                    },
                    { ...opt, ...opts }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendImageAsSticker: {
            async value(jid, mediaPath, quoted, options = {}) {
                const { data: buff } = await conn.getFile(mediaPath)
                const buffer =
                    options && (options.packname || options.author)
                        ? await writeExifImg(buff, options)
                        : await imageToWebp(buff)
                await conn.sendMessage(jid, { sticker: buffer, ...options }, { quoted })
                return buffer
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendVideoAsSticker: {
            async value(jid, mediaPath, quoted, options = {}) {
                const { data: buff } = await conn.getFile(mediaPath)
                const buffer =
                    options && (options.packname || options.author)
                        ? await writeExifVid(buff, options)
                        : await videoToWebp(buff)
                await conn.sendMessage(jid, { sticker: buffer, ...options }, { quoted })
                return buffer
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendContact: {
            async value(jid, data, quoted, options) {
                const contacts = []
                for (let [number, name] of data || []) {
                    number = String(number || '').replace(/[^0-9]/g, '')
                    if (!number) continue
                    const njid = number + '@s.whatsapp.net'
                    const biz = (await conn.getBusinessProfile(njid)) || {}
                    const ppUrl = await conn.getProfilePicture(njid).catch(() => null)
                    const ppBuffer = ppUrl ? await conn.getFile(ppUrl).catch(() => null) : null

                    const formattedNumber = await formatPhoneIntl(number)
                    const bizName =
                        (conn.chats?.[njid] || {}).vname ||
                        conn.chats?.[njid]?.name ||
                        (await conn.getName(njid)) ||
                        name

                    const lines = [
                        'BEGIN:VCARD',
                        'VERSION:3.0',
                        `FN:${String(name).replace(/\n/g, '\\n')}`,
                        `item1.TEL;waid=${number}:${formattedNumber}`,
                        'item1.X-ABLabel:Ponsel',
                        biz.description && ppBuffer?.data ? `PHOTO;BASE64:${ppBuffer.data.toString('base64')}` : '',
                        biz.description ? `X-WA-BIZ-DESCRIPTION:${biz.description.replace(/\n/g, '\\n')}` : '',
                        biz.description ? `X-WA-BIZ-NAME:${String(bizName).replace(/\n/g, '\\n')}` : '',
                        'END:VCARD',
                    ].filter(Boolean)

                    contacts.push({ vcard: lines.join('\n'), displayName: name })
                }
                return conn.sendMessage(
                    jid,
                    {
                        contacts: {
                            ...options,
                            displayName: (contacts.length > 1 ? `${contacts.length} kontak` : contacts[0]?.displayName) || null,
                            contacts,
                        },
                    },
                    { quoted, ...options }
                )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        reply: {
            value(jid, text = '', quoted, options) {
                return Buffer.isBuffer(text)
                    ? conn.sendFile(jid, text, 'file', '', quoted, false, options)
                    : conn.sendMessage(
                          jid,
                          { ...options, text, mentions: conn.parseMention(text) },
                          { quoted, ...options, mentions: conn.parseMention(text) }
                      )
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendText: {
            value(jid, text, quoted = '', options) {
                return conn.sendMessage(jid, { text, ...options }, { quoted })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendGroupV4Invite: {
            async value(
                jid,
                participant,
                inviteCode,
                inviteExpiration,
                groupName = 'unknown subject',
                caption = 'Invitation to join my WhatsApp group',
                options = {}
            ) {
                const msg = proto.Message.fromObject({
                    groupInviteMessage: {
                        inviteCode,
                        inviteExpiration: parseInt(inviteExpiration) || Math.floor(Date.now() / 1000) + 3 * 86400,
                        groupJid: jid,
                        groupName: groupName || (await conn.getName(jid)),
                        caption,
                    },
                })
                const message = await conn.prepareMessageFromContent(participant, msg, options)
                await conn.relayWAMessage(message)
                return message
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        cMod: {
            async value(jid, message, text = '', sender = conn.user?.jid, options = {}) {
                if (options.mentions && !Array.isArray(options.mentions)) options.mentions = [options.mentions]
                const copy = typeof message?.toJSON === 'function' ? message.toJSON() : { ...message }
                copy.message = { ...(copy.message || {}) }
                delete copy.message.messageContextInfo
                delete copy.message.senderKeyDistributionMessage
                const mtype = Object.keys(copy.message)[0]
                if (!mtype) return proto.WebMessageInfo.create(copy)
                const msg = copy.message
                const content = msg[mtype]

                if (typeof content === 'string') msg[mtype] = text || content
                else if (content && typeof content === 'object') {
                    if (content.caption) content.caption = text || content.caption
                    else if (content.text) content.text = text || content.text
                    msg[mtype] = {
                        ...content,
                        ...options,
                        contextInfo: {
                            ...(content.contextInfo || {}),
                            mentionedJid: options.mentions || content.contextInfo?.mentionedJid || [],
                        },
                    }
                }

                copy.key = { ...(copy.key || {}) }
                if (copy.participant) sender = copy.participant = sender || copy.participant
                else if (copy.key.participant) sender = copy.key.participant = sender || copy.key.participant
                if (copy.key.remoteJid?.includes('@s.whatsapp.net') || copy.key.remoteJid?.includes('@broadcast')) {
                    sender = sender || copy.key.remoteJid
                }
                copy.key.remoteJid = jid
                copy.key.fromMe = areJidsSameUser(sender, conn.user?.id || conn.user?.jid) || false
                return proto.WebMessageInfo.create(copy)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        cMods: {
            value(jid, message, text = '', sender = conn.user?.jid, options = {}) {
                const copy = typeof message?.toJSON === 'function' ? message.toJSON() : { ...message }
                copy.message = { ...(copy.message || {}) }
                const isEphemeral = !!copy.message?.ephemeralMessage
                let mtype = Object.keys(copy.message)[0]
                if (isEphemeral && copy.message.ephemeralMessage?.message) {
                    mtype = Object.keys(copy.message.ephemeralMessage.message)[0]
                }
                const msg = isEphemeral ? copy.message.ephemeralMessage.message : copy.message
                if (!mtype || !msg) return proto.WebMessageInfo.create(copy)
                const content = msg[mtype]

                if (typeof content === 'string') msg[mtype] = text || content
                else if (content && typeof content === 'object') {
                    if (content.caption) content.caption = text || content.caption
                    else if (content.text) content.text = text || content.text
                    msg[mtype] = { ...content, ...options }
                }

                copy.key = { ...(copy.key || {}) }
                if (copy.participant) sender = copy.participant = sender || copy.participant
                else if (copy.key.participant) sender = copy.key.participant = sender || copy.key.participant
                if (copy.key.remoteJid?.includes('@s.whatsapp.net') || copy.key.remoteJid?.includes('@broadcast')) {
                    sender = sender || copy.key.remoteJid
                }
                copy.key.remoteJid = jid
                copy.key.fromMe = areJidsSameUser(sender, conn.user?.id || conn.user?.jid) || false
                return proto.WebMessageInfo.create(copy)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        copyNForward: {
            async value(jid, message, forwardingScore = true, options = {}) {
                let m = generateForwardMessageContent(message, !!forwardingScore)
                const mtype = Object.keys(m)[0]
                if (forwardingScore && typeof forwardingScore === 'number' && forwardingScore > 1 && m[mtype]?.contextInfo) {
                    m[mtype].contextInfo.forwardingScore += forwardingScore
                }
                m = generateWAMessageFromContent(jid, m, { ...options, userJid: conn.user?.id || conn.user?.jid })
                await conn.relayMessage(jid, m.message, { messageId: m.key.id, additionalAttributes: { ...options } })
                return m
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        fakeReply: {
            async value(jid, text = '', fakeJid = conn.user?.jid, fakeText = '', fakeGroupJid, options) {
                return conn.reply(jid, text, {
                    key: {
                        fromMe: areJidsSameUser(fakeJid, conn.user?.id || conn.user?.jid),
                        participant: fakeJid,
                        ...(fakeGroupJid ? { remoteJid: fakeGroupJid } : {}),
                    },
                    message: { conversation: fakeText },
                    ...options,
                })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        loadMessage: {
            value:
                conn.loadMessage ||
                (async (messageID) => {
                    return Object.entries(conn.chats || {})
                        .filter(([_, { messages }]) => typeof messages === 'object')
                        .find(([_, { messages }]) =>
                            Object.entries(messages).find(([k, v]) => k === messageID || v?.key?.id === messageID)
                        )?.[1]?.messages?.[messageID]
                }),
            writable: true,
            enumerable: true,
            configurable: true,
        },

        downloadAndSaveMediaMessage: {
            async value(message, filename, attachExtension = true) {
                const quoted = message?.msg || message
                const mime = quoted?.mimetype || ''
                const messageType = message?.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0]
                const buffer = await conn.downloadM(quoted, messageType)
                const type = await fileTypeFromBuffer(buffer)
                const trueFileName = attachExtension ? `${filename}.${type?.ext || 'bin'}` : filename
                await fs.promises.writeFile(trueFileName, buffer)
                return trueFileName
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        toMentionJid: {
            value(jid) {
                if (!jid) return null
                const s = conn.decodeJid(String(jid))
                if (s.endsWith('@lid')) {
                    const cached = conn.isLid?.get?.(s)
                    if (typeof cached === 'string' && cached.endsWith('@s.whatsapp.net')) return cached
                    const resolved = conn.getJid(s)
                    if (typeof resolved === 'string' && !resolved.endsWith('@lid')) return resolved
                    return s
                }
                if (s.endsWith('@s.whatsapp.net')) {
                    const digits = s.split('@')[0]
                    const lid = `${digits}@lid`
                    if (conn.isLid?.has?.(lid)) {
                        const cached = conn.isLid.get(lid)
                        if (typeof cached === 'string' && cached.endsWith('@s.whatsapp.net')) return cached
                        return lid
                    }
                    if (conn._lidMiss?.has?.(lid)) return lid
                    if (digits.length >= 14) {
                        const knownPn = global.db?.data?.users?.[s] || conn.chats?.[s]
                        if (knownPn) return s
                        return lid
                    }
                }
                return s
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        normalizeMentionText: {
            value(text) {
                if (!text || typeof text !== 'string' || !text.includes('@')) return text
                return text.replace(/@(\d{5,16})(?!\d)/g, (full, digits) => {
                    const pn = conn.isLid?.get?.(`${digits}@lid`)
                    if (typeof pn === 'string' && pn.endsWith('@s.whatsapp.net')) return `@${pn.split('@')[0]}`
                    return full
                })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        parseMention: {
            value(text) {
                if (!text || typeof text !== 'string') return []
                const match = [...text.matchAll(/@(\d{5,16})(?!\d)/g)].map((m) => m[1])
                const out = []
                for (const id of match) {
                    const lid = `${id}@lid`
                    const pn = conn.isLid?.get?.(lid)
                    if (typeof pn === 'string' && pn.endsWith('@s.whatsapp.net')) out.push(pn)
                    else out.push(`${id}@s.whatsapp.net`)
                }
                return [...new Set(out)]
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        chatRead: {
            async value(jid, participant = conn.user?.jid, messageID) {
                return conn.sendReadReceipt(jid, participant, [messageID])
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        sendTextWithMentions: {
            async value(jid, text, quoted, options = {}) {
                return conn.sendMessage(jid, { text, mentions: conn.parseMention(text), ...options }, { quoted })
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getProfilePicture: {
            async value(jid, type = 'preview') {
                jid = conn.decodeJid(jid)
                try {
                    const pic = await conn._client.profile.getProfilePicture(jid, type)
                    return pic?.url || null
                } catch {
                    return null
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        profilePictureUrl: {
            async value(jid, type = 'preview', timeoutMs) {
                jid = conn.decodeJid(jid)
                const result = await conn.query(
                    {
                        tag: 'iq',
                        attrs: { target: jid, to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:profile:picture' },
                        content: [{ tag: 'picture', attrs: { type, query: 'url' } }],
                    },
                    timeoutMs
                )
                const picture = getBinaryNodeChild(result, 'picture')
                return picture?.attrs?.url
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getName: {
            async value(jid = '', withoutContact = false) {
                if (!jid) return 'Unknown'
                jid = conn.decodeJid(jid)
                jid = conn.getJid(jid) || jid
                withoutContact = conn.withoutContact || withoutContact

                if (jid.endsWith('@g.us')) {
                    try {
                        const data = await conn.groupMetadata(jid)
                        if (data?.subject) return data.subject
                    } catch {}
                    return `Group ${jid.split('@')[0]}`
                }
                if (jid === '0@s.whatsapp.net') return 'WhatsApp'
                if (conn.user && areJidsSameUser(jid, conn.user.jid || conn.user.id)) {
                    return conn.user.name || conn.user.verifiedName || 'Me'
                }

                const chat = conn.chats?.[jid] || {}
                if (!withoutContact) {
                    const nama = chat.name || chat.subject || chat.vname || chat.notify || chat.verifiedName
                    if (nama) return nama
                    const contactName = await conn._contactName?.(jid)
                    if (contactName) return contactName
                }
                if (jid.endsWith('@lid')) return jid.split('@')[0]
                return formatPhoneIntl(jid.replace('@s.whatsapp.net', ''))
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        processMessageStubType: {
            async value(m) {
                if (!m?.messageStubType) return
                const chat = conn.decodeJid(m.key?.remoteJid || m.message?.senderKeyDistributionMessage?.groupId || '')
                if (!chat || chat === 'status@broadcast') return

                if (
                    [
                        WAMessageStubType.GROUP_PARTICIPANT_ADD,
                        WAMessageStubType.GROUP_PARTICIPANT_REMOVE,
                        WAMessageStubType.GROUP_PARTICIPANT_PROMOTE,
                        WAMessageStubType.GROUP_PARTICIPANT_DEMOTE,
                        WAMessageStubType.GROUP_PARTICIPANT_INVITE,
                        WAMessageStubType.GROUP_PARTICIPANT_LEAVE,
                        WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER,
                    ].includes(m.messageStubType)
                ) {
                    try {
                        const param = m.messageStubParameters?.[0]
                        if (param && typeof param === 'string') {
                            const parsed = JSON.parse(param)
                            if (parsed?.id?.endsWith('@lid') && parsed?.phoneNumber?.endsWith('@s.whatsapp.net')) {
                                rememberLidPn(parsed.id, parsed.phoneNumber)
                            }
                        }
                    } catch {}
                }

                const emitGroupUpdate = (update) => {
                    conn.ev.emit('groups.update', [{ id: chat, ...update }])
                }

                switch (m.messageStubType) {
                    case WAMessageStubType.REVOKE:
                    case WAMessageStubType.GROUP_CHANGE_INVITE_LINK:
                        if (m.messageStubParameters) emitGroupUpdate({ revoke: m.messageStubParameters[0] })
                        break
                    case WAMessageStubType.GROUP_CHANGE_ICON:
                        if (m.messageStubParameters) emitGroupUpdate({ icon: m.messageStubParameters[0] })
                        break
                }

                if (!chat.endsWith('@g.us')) return
                const chatData = conn.chats[chat] || (conn.chats[chat] = { id: chat })
                chatData.isChats = true
                const metadata = await conn.groupMetadata(chat).catch(() => null)
                if (!metadata) return
                chatData.subject = metadata.subject
                chatData.metadata = metadata
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        insertAllGroup: {
            async value() {
                const groups = (await conn.groupFetchAllParticipating().catch(() => null)) || {}
                for (const group in groups) {
                    conn.chats[group] = {
                        ...(conn.chats[group] || {}),
                        id: group,
                        subject: groups[group].subject,
                        isChats: true,
                        metadata: groups[group],
                    }
                }
                return conn.chats
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        pushMessage: {
            async value(m) {
                if (!m) return
                if (!Array.isArray(m)) m = [m]
                for (const message of m) {
                    try {
                        if (!message) continue
                        if (message.messageStubType && message.messageStubType !== WAMessageStubType.CIPHERTEXT) {
                            conn.processMessageStubType(message).catch(console.error)
                        }
                        const _mtype = Object.keys(message.message || {})
                        if (!_mtype.length) continue

                        const mtype =
                            (!['senderKeyDistributionMessage', 'messageContextInfo'].includes(_mtype[0]) && _mtype[0]) ||
                            (_mtype.length >= 3 && _mtype[1] !== 'messageContextInfo' && _mtype[1]) ||
                            _mtype[_mtype.length - 1]

                        const chat = conn.decodeJid(
                            message.key?.remoteJid || message.message?.senderKeyDistributionMessage?.groupId || ''
                        )
                        if (message.message?.[mtype]?.contextInfo?.quotedMessage) {
                            const context = message.message[mtype].contextInfo
                            let participant = conn.decodeJid(context.participant)
                            const remoteJid = conn.decodeJid(context.remoteJid || participant)
                            const quoted = message.message[mtype].contextInfo.quotedMessage

                            if (remoteJid && remoteJid !== 'status@broadcast' && quoted && typeof quoted === 'object') {
                                let qMtype = Object.keys(quoted)[0]
                                if (qMtype === 'conversation') {
                                    quoted.extendedTextMessage = { text: quoted[qMtype] }
                                    delete quoted.conversation
                                    qMtype = 'extendedTextMessage'
                                }
                                if (qMtype && quoted[qMtype] && typeof quoted[qMtype] === 'object') {
                                    if (!quoted[qMtype].contextInfo) quoted[qMtype].contextInfo = {}
                                    quoted[qMtype].contextInfo.mentionedJid =
                                        context.mentionedJid || quoted[qMtype].contextInfo.mentionedJid || []
                                }

                                const isGroup = remoteJid.endsWith('g.us')
                                if (isGroup && !participant) participant = remoteJid

                                const qM = {
                                    key: {
                                        remoteJid,
                                        fromMe: areJidsSameUser(conn.user?.jid || conn.user?.id, remoteJid),
                                        id: context.stanzaId,
                                        participant,
                                    },
                                    message: quoted,
                                    ...(isGroup ? { participant } : {}),
                                }

                                const qChats =
                                    conn.chats[participant] || (conn.chats[participant] = { id: participant, isChats: !isGroup })
                                if (!qChats.messages) qChats.messages = {}
                                if (!qChats.messages[context.stanzaId] && !qM.key.fromMe) qChats.messages[context.stanzaId] = qM

                                const qChatsMessages = Object.entries(qChats.messages)
                                if (qChatsMessages.length > 40) qChats.messages = Object.fromEntries(qChatsMessages.slice(30))
                            }
                        }

                        if (!chat || chat === 'status@broadcast') continue
                        const isGroup = chat.endsWith('@g.us')
                        let chats = conn.chats[chat]
                        if (!chats) {
                            if (isGroup) await conn.insertAllGroup().catch(console.error)
                            chats = conn.chats[chat] = { id: chat, isChats: true, ...(conn.chats[chat] || {}) }
                        }

                        let metadata, sender
                        if (isGroup) {
                            if (!chats.subject || !chats.metadata) {
                                metadata = (await conn.groupMetadata(chat).catch(() => ({}))) || {}
                                if (!chats.subject) chats.subject = metadata.subject || ''
                                if (!chats.metadata) chats.metadata = metadata
                            }
                            sender = conn.getJid(
                                (message.key?.fromMe && conn.user?.id) ||
                                    message.key?.participantAlt ||
                                    message.key?.participantPn ||
                                    message.participant ||
                                    message.key?.participant ||
                                    chat ||
                                    ''
                            )
                            if (sender !== chat) {
                                const senderChat = conn.chats[sender] || (conn.chats[sender] = { id: sender })
                                if (!senderChat.name) senderChat.name = message.pushName || senderChat.name || ''
                            }
                        } else if (!chats.name) {
                            chats.name = message.pushName || chats.name || ''
                        }

                        if (['senderKeyDistributionMessage', 'messageContextInfo'].includes(mtype)) continue
                        chats.isChats = true
                        if (!chats.messages) chats.messages = {}

                        const fromMe = message.key?.fromMe || areJidsSameUser(sender || chat, conn.user?.id || conn.user?.jid)
                        if (
                            mtype !== 'protocolMessage' &&
                            !fromMe &&
                            message.messageStubType !== WAMessageStubType.CIPHERTEXT &&
                            message.message
                        ) {
                            delete message.message.messageContextInfo
                            delete message.message.senderKeyDistributionMessage
                            chats.messages[message.key.id] = toPlainWebMessageInfo(message)

                            const chatsMessages = Object.entries(chats.messages)
                            if (chatsMessages.length > 40) chats.messages = Object.fromEntries(chatsMessages.slice(30))
                        }
                    } catch (e) {
                        console.error(e)
                    }
                }
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        format: {
            value(...args) {
                return util.format(...args)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        getBuffer: {
            async value(url, options) {
                try {
                    const res = await fetch(url, {
                        method: 'get',
                        headers: { DNT: 1, 'Upgrade-Insecure-Request': 1 },
                        signal: AbortSignal.timeout(30000),
                        ...options,
                    })
                    if (!res.ok) return undefined
                    return Buffer.from(await res.arrayBuffer())
                } catch {}
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },

        serializeM: {
            value(m) {
                return smsg(conn, m)
            },
            writable: true,
            enumerable: true,
            configurable: true,
        },
    })

    if (conn.user && conn.user.id) conn.user.jid = conn.decodeJid(conn.user.id)
    if (!conn.chats) conn.chats = {}

    if (!conn._simpleEventsBound) {
        conn._simpleEventsBound = true

        conn.ev.on('connection.update', (update) => {
            if (update?.connection === 'open' || update?.connection === 'connecting') seedOwnLid()
        })

        function updateNameToDb(contacts) {
            if (!contacts) return
            for (const contact of contacts) {
                const id = conn.decodeJid(contact.id)
                if (!id) continue
                const existingChat = conn.chats[id] || { id }
                conn.chats[id] = {
                    ...existingChat,
                    ...contact,
                    id,
                    ...(id.endsWith('@g.us')
                        ? { subject: contact.subject || existingChat.subject || '' }
                        : { name: contact.notify || existingChat.name || existingChat.notify || '' }),
                }
            }
        }

        conn.ev.on('contacts.upsert', updateNameToDb)
        conn.ev.on('groups.update', updateNameToDb)

        conn.ev.on('chats.set', async ({ chats }) => {
            for (let { id, name, readOnly } of chats || []) {
                id = conn.decodeJid(id)
                if (!id) continue
                const isGroup = id.endsWith('@g.us')
                const chatData = conn.chats[id] || (conn.chats[id] = { id })
                chatData.isChats = !readOnly
                if (name) chatData[isGroup ? 'subject' : 'name'] = name
                if (isGroup) {
                    const metadata = await conn.groupMetadata(id).catch(() => null)
                    if (!metadata) continue
                    chatData.subject = name || metadata.subject
                    chatData.metadata = metadata
                }
            }
        })

        conn.ev.on('group-participants.update', async ({ id }) => {
            try {
                id = conn.decodeJid(id)
                if (!id) return
                if (!(id in conn.chats)) conn.chats[id] = { id }
                conn.chats[id].isChats = true
                const groupMetadata = await conn.groupMetadata(id).catch(() => null)
                if (groupMetadata) {
                    conn.chats[id] = {
                        ...conn.chats[id],
                        subject: groupMetadata.subject,
                        metadata: groupMetadata,
                    }
                }
            } catch (err) {
                console.error('Error group-participants.update:', err)
            }
        })

        conn.ev.on('groups.update', async function groupUpdatePushToDb(groupsUpdates) {
            for (const update of groupsUpdates || []) {
                const id = conn.decodeJid(update.id)
                if (!id || !id.endsWith('@g.us')) continue
                const chatData = conn.chats[id] || (conn.chats[id] = { id })
                chatData.isChats = true
                const metadata = await conn.groupMetadata(id).catch(() => null)
                if (!metadata) continue
                chatData.subject = metadata.subject
                chatData.metadata = metadata
            }
        })

        conn.ev.on('chats.upsert', async function chatsUpsertPushToDb(chatsUpsert) {
            const { id, name } = chatsUpsert || {}
            if (!id) return
            const chatData = (conn.chats[id] = { ...conn.chats[id], ...chatsUpsert, isChats: true })
            if (id.endsWith('@g.us')) {
                const metadata = await conn.groupMetadata(id).catch(() => null)
                if (metadata) {
                    chatData.subject = name || metadata.subject
                    chatData.metadata = metadata
                }
            }
        })

        conn.ev.on('presence.update', async function presenceUpdatePushToDb({ id, presences }) {
            if (!presences) return
            const sender = Object.keys(presences)[0] || id
            const _sender = conn.decodeJid(sender)
            if (!_sender) return
            const presence = presences[sender]?.['lastKnownPresence'] || 'composing'
            const chatData = conn.chats[_sender] || (conn.chats[_sender] = { id: sender })
            chatData.presences = presence
            if (id?.endsWith('@g.us')) {
                if (!conn.chats[id]) {
                    const metadata = await conn.groupMetadata(id).catch(() => null)
                    if (metadata) conn.chats[id] = { id, subject: metadata.subject, metadata }
                }
                if (conn.chats[id]) conn.chats[id].isChats = true
            }
        })

        conn.ev.on('lid-mapping.update', (updates) => {
            if (!Array.isArray(updates)) return
            for (const { lid, pn } of updates) rememberLidPn(lid, pn)
        })
    }

    Object.defineProperty(conn, 'name', { value: 'WASocket', configurable: true })
    return conn
}

export function smsg(conn, m) {
    if (!m) return m
    const M = proto.WebMessageInfo
    const rawKey = m.key ? { ...m.key } : null
    try {
        m = typeof M?.create === 'function' ? M.create(m) : m
    } catch {
        return m
    }

    if (m.key) {
        if (rawKey) {
            for (const extra of ['participantAlt', 'remoteJidAlt', 'participantPn', 'remoteJidPn', 'senderPn', 'senderLid']) {
                if (rawKey[extra] !== undefined && m.key[extra] === undefined) {
                    m.key[extra] = rawKey[extra]
                }
            }
        }

        const rJid = conn.decodeJid(m.key.remoteJid || '')
        const rAlt = conn.decodeJid(m.key.remoteJidAlt || m.key.remoteJidPn || '')
        if (rJid.endsWith('@lid') && rAlt.endsWith('@s.whatsapp.net')) {
            conn.isLid?.set?.(rJid, rAlt)
            conn._lidMiss?.delete?.(rJid)
        } else if (rAlt.endsWith('@lid') && rJid.endsWith('@s.whatsapp.net')) {
            conn.isLid?.set?.(rAlt, rJid)
            conn._lidMiss?.delete?.(rAlt)
        }

        const pJid = conn.decodeJid(m.key.participant || m.key.senderLid || '')
        const pAlt = conn.decodeJid(m.key.participantAlt || m.key.participantPn || m.key.senderPn || '')
        if (pJid.endsWith('@lid') && pAlt.endsWith('@s.whatsapp.net')) {
            conn.isLid?.set?.(pJid, pAlt)
            conn._lidMiss?.delete?.(pJid)
        } else if (pAlt.endsWith('@lid') && pJid.endsWith('@s.whatsapp.net')) {
            conn.isLid?.set?.(pAlt, pJid)
            conn._lidMiss?.delete?.(pAlt)
        }

        m.id = m.key.id || ''
        m.isZapo = !!m.id && ZAPO_ID_RE.test(m.id)
        let chatJid = m.key.remoteJid
        if (chatJid?.endsWith('@lid')) {
            chatJid = m.key.remoteJidAlt || m.key.remoteJidPn || conn.getJid(chatJid) || chatJid
        }
        m.chat = conn.decodeJid(chatJid || m.message?.senderKeyDistributionMessage?.groupId || m.key.remoteJid || '')
        m.isGroup =
            m.chat?.endsWith('@g.us') ||
            m.key.remoteJid?.endsWith('@g.us') ||
            m.message?.senderKeyDistributionMessage?.groupId?.endsWith('@g.us') ||
            false

        const senderJid = m.key.fromMe
            ? conn.user?.id || conn.user?.jid || ''
            : m.key.participantAlt ||
              m.key.participantPn ||
              (m.key.remoteJid?.endsWith('@lid') ? m.key.remoteJidAlt || m.key.remoteJidPn : undefined) ||
              m.key.senderPn ||
              conn.getJid(m.key.participant || m.key.remoteJid || m.key.senderLid || m.chat || '') ||
              m.key.participant ||
              m.key.senderLid ||
              m.key.remoteJid ||
              m.participant ||
              m.chat ||
              ''

        m.sender = conn.decodeJid(senderJid)
        m.fromMe = m.key.fromMe || areJidsSameUser(m.sender, conn.user?.id || conn.user?.jid)
    }

    if (m.message && typeof m.message === 'object') {
        const mtype = Object.keys(m.message)
        m.mtype =
            (!['senderKeyDistributionMessage', 'messageContextInfo'].includes(mtype[0]) && mtype[0]) ||
            (mtype.length >= 3 && mtype[1] !== 'messageContextInfo' && mtype[1]) ||
            mtype[mtype.length - 1] ||
            'conversation'

        m.msg = m.message[m.mtype] || m.message

        if (m.chat === 'status@broadcast' && ['protocolMessage', 'senderKeyDistributionMessage'].includes(m.mtype)) {
            m.chat = (m.key?.remoteJid !== 'status@broadcast' && m.key?.remoteJid) || m.sender
        }

        if (m.mtype === 'protocolMessage' && m.msg?.key) {
            if (m.msg.key.remoteJid === 'status@broadcast') m.msg.key.remoteJid = m.chat
            if (!m.msg.key.participant || m.msg.key.participant === 'status_me') m.msg.key.participant = m.sender
            m.msg.key.fromMe = conn.decodeJid(m.msg.key.participant) === conn.decodeJid(conn.user?.id || conn.user?.jid)
            if (!m.msg.key.fromMe && m.msg.key.remoteJid === conn.decodeJid(conn.user?.id || conn.user?.jid)) {
                m.msg.key.remoteJid = m.sender
            }
        }

        let rawText = m.msg?.text || m.msg?.caption || m.msg?.contentText || (typeof m.msg === 'string' ? m.msg : '')
        if (typeof rawText !== 'string') {
            if (
                [
                    'protocolMessage',
                    'messageContextInfo',
                    'stickerMessage',
                    'lottieStickerMessage',
                    'audioMessage',
                    'senderKeyDistributionMessage',
                ].includes(m.mtype)
            ) {
                rawText = ''
            } else {
                rawText = m.msg?.selectedDisplayText || m.msg?.hydratedTemplate?.hydratedContentText || ''
            }
        }
        m.text = typeof rawText === 'string' ? rawText : ''

        m.mentionedJid = (m.msg?.contextInfo?.mentionedJid || []).map((jid) => conn.getJid(jid) || jid)

        const quotedRaw = m.msg?.contextInfo?.quotedMessage || null
        if (quotedRaw && typeof quotedRaw === 'object') {
            const type = Object.keys(quotedRaw)[0]
            let qObj = type ? quotedRaw[type] : null
            if (typeof qObj === 'string') qObj = { text: qObj }

            if (qObj && typeof qObj === 'object') {
                m.quoted = qObj
                m.quoted.mtype = type
                m.quoted.id = m.msg?.contextInfo?.stanzaId || ''
                m.quoted.chat = conn.decodeJid(m.msg?.contextInfo?.remoteJid || m.chat || m.sender)
                m.quoted.isZapo = !!m.quoted.id && ZAPO_ID_RE.test(m.quoted.id)
                m.quoted.sender =
                    conn.getJid(m.msg?.contextInfo?.participant) ||
                    conn.getJid(m.msg?.contextInfo?.remoteJid) ||
                    m.sender

                const _quotedMe = conn.user?.id || conn.user?.jid || ''
                const _quotedMeLid = conn.authState?.creds?.meLid || (conn._client?.getCredentials?.() || {}).meLid || ''

                m.quoted.fromMe =
                    !!m.quoted.sender &&
                    !!_quotedMe &&
                    (areJidsSameUser(m.quoted.sender, _quotedMe) ||
                        conn.decodeJid(m.quoted.sender) === conn.decodeJid(_quotedMe) ||
                        (!!_quotedMeLid &&
                            String(m.quoted.sender).split('@')[0] === String(_quotedMeLid).split('@')[0]))

                m.quoted.participant = m.msg?.contextInfo?.participant || (m.quoted.fromMe ? _quotedMe : m.quoted.sender)
                if (m.quoted.id && !m.quoted.fromMe) {
                    const _stored = conn.chats?.[conn.decodeJid(m.chat)]?.messages?.[m.quoted.id]
                    if (_stored && typeof _stored.key?.fromMe === 'boolean') m.quoted.fromMe = _stored.key.fromMe
                }

                const qText =
                    m.quoted.text || m.quoted.caption || m.quoted.contentText || (typeof m.quoted === 'string' ? m.quoted : '')
                m.quoted.text = typeof qText === 'string' ? qText : ''

                const _qName = conn.chats && conn.chats[conn.decodeJid(m.quoted.sender)]
                if (_qName && _qName.name) m.quoted.name = _qName.name
                if (!m.quoted.name) {
                    conn.getName(m.quoted.sender)
                        .then((n) => {
                            if (n && !m.quoted.name) m.quoted.name = n
                        })
                        .catch(() => {})
                }

                m.quoted.mentionedJid = (m.quoted.contextInfo?.mentionedJid || []).map((jid) => conn.getJid(jid) || jid)

                const vM = (m.quoted.fakeObj = createWebMessageInfo({
                    key: { fromMe: m.quoted.fromMe, remoteJid: m.quoted.chat, id: m.quoted.id },
                    message: quotedRaw,
                    ...(m.isGroup ? { participant: m.quoted.sender } : {}),
                }))

                m.getQuotedObj = m.getQuotedMessage = async () => {
                    if (!m.quoted.id) return null
                    const q = createWebMessageInfo((await conn.loadMessage(m.quoted.id)) || vM)
                    return smsg(conn, q)
                }

                m.quoted.download = (saveToFile = false) =>
                    conn.downloadM(m.quoted, (m.quoted.mtype || '').replace(/message/i, ''), saveToFile)
                m.quoted.reply = (text, chatId, options) => conn.reply(chatId ? chatId : m.chat, text, vM, options)
                m.quoted.copy = () => smsg(conn, createWebMessageInfo(toPlainWebMessageInfo(vM)))
                m.quoted.forward = (jid, forceForward = false) => conn.forwardMessage(jid, vM, forceForward)
                m.quoted.copyNForward = (jid, forceForward = true, options = {}) =>
                    conn.copyNForward(jid, vM, forceForward, options)
                m.quoted.cMod = (jid, text = '', sender = m.quoted.sender, options = {}) =>
                    conn.cMod(jid, vM, text, sender, options)
                m.quoted.delete = () => conn.sendMessage(m.quoted.chat, { delete: vM.key })
                m.quoted.react = (text) => conn.sendMessage(m.quoted.chat, { react: { text, key: vM.key } })
            }
        }
    } else {
        m.text = ''
    }

    m.name = m.pushName || ''
    if (!m.name) {
        const _name = conn.chats && conn.chats[conn.decodeJid(m.sender)]
        if (_name && _name.name) m.name = _name.name
    }
    if (!m.name) {
        conn.getName(m.sender)
            .then((n) => {
                if (n && !m.name) m.name = n
            })
            .catch(() => {})
    }

    m.download = (saveToFile = false) => conn.downloadM(m.msg, (m.mtype || '').replace(/message/i, ''), saveToFile)
    m.reply = (text, chatId, options) => conn.reply(chatId ? chatId : m.chat, text, m, options)
    m.Audio = (audio, ptt = false, options = {}) => conn.Audio(m.chat, audio, m, ptt, options)
    m.Video = (video, caption = '', options = {}) => conn.Video(m.chat, video, caption, m, options)
    m.Image = (image, caption = '', options = {}) => conn.Image(m.chat, image, caption, m, options)
    m.copy = () => smsg(conn, createWebMessageInfo(toPlainWebMessageInfo(m)))
    m.forward = (jid = m.chat, forceForward = false, options = {}) => conn.copyNForward(jid, m, forceForward, options)
    m.copyNForward = (jid = m.chat, forceForward = true, options = {}) =>
        conn.copyNForward(jid, m, forceForward, options)
    m.cMod = (jid, text = '', sender = m.sender, options = {}) => conn.cMod(jid, m, text, sender, options)
    m.delete = () => conn.sendMessage(m.chat, { delete: m.key })
    m.react = (text) => conn.sendMessage(m.chat, { react: { text, key: m.key } })

    return m
}

export function logic(check, inp, out) {
    if (inp.length !== out.length) throw new Error('Input and Output must have same length')
    for (const i in inp) if (util.isDeepStrictEqual(check, inp[i])) return out[i]
    return null
}

export function protoType() {
    Buffer.prototype.toArrayBuffer = function toArrayBufferV2() {
        const ab = new ArrayBuffer(this.length)
        const view = new Uint8Array(ab)
        for (let i = 0; i < this.length; ++i) view[i] = this[i]
        return ab
    }
    Buffer.prototype.toArrayBufferV2 = function toArrayBuffer() {
        return this.buffer.slice(this.byteOffset, this.byteOffset + this.byteLength)
    }
    ArrayBuffer.prototype.toBuffer = function toBuffer() {
        return Buffer.from(new Uint8Array(this))
    }
    Uint8Array.prototype.getFileType =
        ArrayBuffer.prototype.getFileType =
        Buffer.prototype.getFileType =
            async function getFileType() {
                return await fileTypeFromBuffer(this)
            }
    String.prototype.isNumber = Number.prototype.isNumber = isNumber
    String.prototype.capitalize = function capitalize() {
        return this.charAt(0).toUpperCase() + this.slice(1)
    }
    String.prototype.capitalizeV2 = function capitalizeV2() {
        return this.split(' ').map((v) => v.capitalize()).join(' ')
    }
    String.prototype.decodeJid = function decodeJid() {
        if (/:\d+@/gi.test(this)) {
            const decode = jidDecode(this) || {}
            return ((decode.user && decode.server && `${decode.user}@${decode.server}`) || this).trim()
        }
        return this.trim()
    }
    Number.prototype.toTimeString = function toTimeString() {
        const seconds = Math.floor((this / 1000) % 60)
        const minutes = Math.floor((this / (60 * 1000)) % 60)
        const hours = Math.floor((this / (60 * 60 * 1000)) % 24)
        const days = Math.floor(this / (24 * 60 * 60 * 1000))
        return [
            days ? `${days} day(s)` : '',
            hours ? `${hours} hour(s)` : '',
            minutes ? `${minutes} minute(s)` : '',
            seconds ? `${seconds} second(s)` : '',
        ]
            .filter(Boolean)
            .join(' ')
    }
    Number.prototype.getRandom = String.prototype.getRandom = Array.prototype.getRandom = getRandom
}

function isNumber() {
    const val = typeof this === 'number' ? this : Number(this)
    return typeof val === 'number' && !isNaN(val)
}

function getRandom() {
    if (Array.isArray(this) || this instanceof String) return this[Math.floor(Math.random() * this.length)]
    return Math.floor(Math.random() * this)
}

export default {
    makeWALegacySocket: attach,
    proto,
    MessageType,
    DisconnectReason,
    Browsers,
    WAMessageStubType,
    S_WHATSAPP_NET,
    WA_DEFAULT_EPHEMERAL,
    areJidsSameUser,
    jidDecode,
    getDevice,
    getBinaryNodeChild,
    extractMessageContent,
    generateMessageID,
    generateForwardMessageContent,
    generateWAMessageFromContent,
    generateWAMessageContent,
    generateWAMessage,
    prepareWAMessageMedia,
    downloadContentFromMessage,
    makeInMemoryStore,
    makeCacheableSignalKeyStore,
    attach,
    smsg,
    logic,
    protoType,
    cleanupTempDir,
}