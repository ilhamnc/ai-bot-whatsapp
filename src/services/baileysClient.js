// Menyesuaikan event dan objek Baileys dengan antarmuka yang dipakai bot.
// Baileys memakai WebSocket sehingga tidak perlu menjalankan Chrome.
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  BufferJSON, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion,
  fetchLatestWaWebVersion, initAuthCreds, jidNormalizedUser, proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { decryptText, encryptText, isEncrypted } from './encryptionService.js';

// Log detail handshake Baileys berisi metadata teknis yang tidak perlu dicetak rutin.
const whatsappLogger = pino({ level: 'warn' });
const fileQueues = new Map();
const VERSION_CACHE_MS = 6 * 60 * 60 * 1000;
const VERSION_FETCH_TIMEOUT_MS = 8000;
const OUTDATED_CLIENT_STATUS = 405;
const GROUP_MEMBERS_CACHE_MS = 2 * 60 * 1000;

function normalizeJid(value) {
  if (typeof value !== 'string' || !value.includes('@')) return '';
  try { return jidNormalizedUser(value.toLowerCase()); }
  catch { return value.toLowerCase(); }
}

function normalizeParticipantJid(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return normalizeJid(/^\d{5,}$/.test(raw) ? `${raw}@s.whatsapp.net` : raw);
}

export function isDirectChatJid(jid) {
  const value = String(jid || '').toLowerCase();
  return value.endsWith('@s.whatsapp.net') || value.endsWith('@c.us') || value.endsWith('@lid');
}

function sameWhatsAppIdentity(left, right) {
  if (left === right) return true;
  const [leftUser, leftServer] = left.split('@');
  const [rightUser, rightServer] = right.split('@');
  const phoneServers = new Set(['c.us', 's.whatsapp.net']);
  return leftUser?.split(':')[0] === rightUser?.split(':')[0]
    && phoneServers.has(leftServer) && phoneServers.has(rightServer);
}

async function resolveJidAliases(ids, mapping) {
  if (!mapping || !ids.length) return [];
  const resolved = await Promise.all(ids.map(async id => {
    if (id.endsWith('@lid')) return mapping.getPNForLID(id);
    if (id.endsWith('@s.whatsapp.net') || id.endsWith('@c.us')) return mapping.getLIDForPN(id);
    return null;
  }));
  return resolved.map(normalizeJid).filter(Boolean);
}

async function hasMatchingIdentity(leftIds, rightIds, mapping, { resolveRight = false } = {}) {
  if (!leftIds.length || !rightIds.length) return false;
  if (leftIds.some(left => rightIds.some(right => sameWhatsAppIdentity(left, right)))) return true;
  if (!mapping) return false;
  try {
    const [leftAliases, rightAliases] = await Promise.all([
      resolveJidAliases(leftIds, mapping),
      resolveRight ? resolveJidAliases(rightIds, mapping) : Promise.resolve([])
    ]);
    const allLeft = [...leftIds, ...leftAliases];
    const allRight = [...rightIds, ...rightAliases];
    return allLeft.some(left => allRight.some(right => sameWhatsAppIdentity(left, right)));
  } catch {
    // Pemetaan LID belum tentu tersedia sebelum WhatsApp menyinkronkannya.
    return false;
  }
}

function withFileLock(file, action) {
  const previous = fileQueues.get(file) || Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  fileQueues.set(file, current);
  return current.finally(() => {
    if (fileQueues.get(file) === current) fileQueues.delete(file);
  });
}

function safeAuthFilename(name) {
  return String(name || '').replace(/[\\/]/g, '__').replace(/:/g, '-');
}

async function writeAuthData(folder, name, value) {
  const file = path.join(folder, safeAuthFilename(name));
  const temporary = `${file}.tmp`;
  const serialized = JSON.stringify(value, BufferJSON.replacer);
  await fs.writeFile(temporary, encryptText(serialized), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(temporary, file);
  try { await fs.chmod(file, 0o600); } catch { /* Mode POSIX tidak tersedia di Windows. */ }
}

async function readAuthData(folder, name) {
  const file = path.join(folder, safeAuthFilename(name));
  return withFileLock(file, async () => {
    let raw;
    try { raw = await fs.readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (isEncrypted(raw)) return JSON.parse(decryptText(raw), BufferJSON.reviver);
    const value = JSON.parse(raw, BufferJSON.reviver);
    await writeAuthData(folder, name, value);
    return value;
  });
}

export async function migrateEncryptedAuthState(folder) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(folder)) {
    if (name.endsWith('.tmp')) {
      await fs.rm(path.join(folder, name), { force: true });
    } else if (name.endsWith('.json')) {
      await readAuthData(folder, name);
    }
  }
}

async function useEncryptedAuthState(folder) {
  await migrateEncryptedAuthState(folder);
  const creds = await readAuthData(folder, 'creds.json') || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const values = {};
          await Promise.all(ids.map(async id => {
            let value = await readAuthData(folder, `${type}-${id}.json`);
            if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            values[id] = value;
          }));
          return values;
        },
        set: async data => {
          const tasks = [];
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type])) {
              const filename = `${type}-${id}.json`;
              const value = data[type][id];
              const file = path.join(folder, safeAuthFilename(filename));
              tasks.push(withFileLock(file, async () => {
                if (value) await writeAuthData(folder, filename, value);
                else await fs.rm(file, { force: true });
              }));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds: () => withFileLock(path.join(folder, 'creds.json'), () => writeAuthData(folder, 'creds.json', creds))
  };
}

function unwrapMessage(message) {
  let content = message || {};
  for (let index = 0; index < 4; index++) {
    const wrapped = content.ephemeralMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.documentWithCaptionMessage?.message
      || content.editedMessage?.message?.protocolMessage?.editedMessage
      || content.editedMessage?.message
      || content.protocolMessage?.editedMessage;
    if (!wrapped) break;
    content = wrapped;
  }
  return content;
}

function messageDetails(raw) {
  const content = unwrapMessage(raw?.message);
  const type = Object.keys(content).find(key => key.endsWith('Message')) || 'conversation';
  const item = content[type] || {};
  const body = content.conversation || item.text || item.caption || '';
  return { type, body, context: item.contextInfo || {}, mimeType: item.mimetype || '' };
}

export class BaileysClient extends EventEmitter {
  constructor(accountId, authDir, options = {}) {
    super();
    this.sessionPath = path.join(authDir, `baileys-${accountId}`);
    this.socket = null;
    this.info = null;
    this.destroyed = false;
    this.reconnectTimer = null;
    this.authState = null;
    this.saveCreds = null;
    this.connectSequence = 0;
    this.cachedVersion = null;
    this.cachedVersionAt = 0;
    this.versionFailures = 0;
    this.badSessionFailures = 0;
    this.groupMembersCache = new Map();
    this.groupMembersCacheMs = options.groupMembersCacheMs ?? GROUP_MEMBERS_CACHE_MS;
    this.makeSocket = options.makeSocket || makeWASocket;
    this.fetchWaWebVersion = options.fetchWaWebVersion || fetchLatestWaWebVersion;
    this.fetchBaileysVersion = options.fetchBaileysVersion || fetchLatestBaileysVersion;
    this.versionCacheMs = options.versionCacheMs ?? VERSION_CACHE_MS;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 3000;
    this.restartDelayMs = options.restartDelayMs ?? 250;
  }

  async resolveWhatsAppVersion({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.cachedVersion && (Date.now() - this.cachedVersionAt) < this.versionCacheMs) {
      return this.cachedVersion;
    }
    const fetchOptions = { signal: AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS) };
    let fallbackVersion;
    for (const fetcher of [this.fetchWaWebVersion, this.fetchBaileysVersion]) {
      try {
        const result = await fetcher(fetchOptions);
        if (Array.isArray(result?.version) && result.version.length === 3) {
          fallbackVersion ??= result.version;
          if (result.isLatest) {
            this.cachedVersion = result.version;
            this.cachedVersionAt = Date.now();
            return result.version;
          }
        }
      } catch (error) {
        console.warn('Gagal memeriksa versi WhatsApp Web terbaru:', error.message);
      }
    }
    return fallbackVersion;
  }

  async initialize() {
    const { state, saveCreds } = await useEncryptedAuthState(this.sessionPath);
    if (this.destroyed) return;
    this.authState = state;
    this.saveCreds = saveCreds;
    await this.connect();
  }

  async connect({ forceRefreshVersion = false } = {}) {
    if (this.destroyed) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const attemptId = ++this.connectSequence;
    this.emit('connecting');

    // Baileys melempar 405 saat versi WhatsApp Web bawaannya sudah usang.
    const version = await this.resolveWhatsAppVersion({ forceRefresh: forceRefreshVersion });
    if (this.destroyed || attemptId !== this.connectSequence) return;

    const previousSocket = this.socket;
    const socket = this.makeSocket({
      ...(version ? { version } : {}),
      auth: this.authState,
      logger: whatsappLogger,
      // Riwayat penuh tidak diperlukan; sinkronisasi awal tetap penting untuk peta ID @lid.
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Abaikan Status/Story WhatsApp agar tidak memicu stream:error ack class="status".
      shouldIgnoreJid: jid => jid === 'status@broadcast'
    });
    this.socket = socket;
    if (previousSocket && previousSocket !== socket) {
      try { previousSocket.end(new Error('Sesi WhatsApp digantikan koneksi baru.')); } catch { /* Koneksi lama sudah tertutup. */ }
    }
    socket.ev.on('creds.update', this.saveCreds);
    socket.ev.on('group-participants.update', ({ id }) => {
      if (this.destroyed || this.socket !== socket || !id) return;
      this.groupMembersCache.delete(id);
    });
    socket.ev.on('groups.update', updates => {
      if (this.destroyed || this.socket !== socket) return;
      for (const group of updates || []) {
        if (group?.id) this.groupMembersCache.delete(group.id);
      }
    });
    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (this.destroyed || this.socket !== socket || type !== 'notify') return;
      for (const raw of messages || []) {
        if (!raw?.message || !raw.key?.remoteJid) continue;
        const message = this.normalizeMessage(raw);
        this.emit('message_create', message);
        if (!message.fromMe) this.emit('message', message);
      }
    });
    socket.ev.on('connection.update', update => {
      if (this.destroyed || this.socket !== socket) return;
      if (update.qr) {
        this.versionFailures = 0;
        this.emit('qr', update.qr);
      }
      if (update.connection === 'open') {
        this.versionFailures = 0;
        this.badSessionFailures = 0;
        const jid = jidNormalizedUser(socket.user?.id || '');
        this.info = { wid: { _serialized: jid, user: jid.split('@')[0] } };
        this.emit('ready');
      }
      if (update.connection !== 'close') return;
      this.info = null;
      const reason = update.lastDisconnect?.error?.output?.statusCode;
      if (reason === DisconnectReason.loggedOut) {
        this.emit('auth_failure', reason);
        return;
      }
      if (reason === DisconnectReason.badSession) {
        this.badSessionFailures += 1;
        // Stream error sementara (mis. ack status) kadang dilaporkan sebagai 500; coba reconnect dulu.
        if (this.badSessionFailures > 3) {
          this.emit('auth_failure', reason);
          return;
        }
        const retryDelayMs = Math.min(this.reconnectDelayMs * this.badSessionFailures, 15000);
        this.emit('disconnected', reason);
        this.reconnectTimer = setTimeout(() => {
          if (!this.destroyed && this.socket === socket) void this.connect();
        }, retryDelayMs);
        return;
      }
      if (reason === DisconnectReason.restartRequired) {
        this.emit('connecting');
        this.reconnectTimer = setTimeout(() => {
          if (!this.destroyed && this.socket === socket) void this.connect();
        }, this.restartDelayMs);
        return;
      }
      const needsVersionRefresh = reason === OUTDATED_CLIENT_STATUS;
      if (needsVersionRefresh) {
        this.cachedVersion = null;
        this.cachedVersionAt = 0;
        this.versionFailures += 1;
      }
      const delayMs = needsVersionRefresh
        ? Math.min(this.reconnectDelayMs * (2 ** Math.min(this.versionFailures - 1, 3)), 30000)
        : this.reconnectDelayMs;
      this.emit('disconnected', reason || 'koneksi terputus');
      this.reconnectTimer = setTimeout(() => {
        if (!this.destroyed && this.socket === socket) {
          void this.connect({ forceRefreshVersion: needsVersionRefresh });
        }
      }, delayMs);
    });
  }

  normalizeMessage(raw) {
    const { type, body, context, mimeType } = messageDetails(raw);
    const from = raw.key.remoteJid;
    const quoted = context.quotedMessage
      ? messageDetails({ message: context.quotedMessage }) : null;
    const participant = context.participant || '';
    const selfIds = [this.info?.wid?._serialized, this.socket?.user?.lid]
      .filter(Boolean).map(jid => jid.split('@')[0].split(':')[0]);
    const quotedFromMe = Boolean(participant && selfIds.includes(participant.split('@')[0].split(':')[0]));
    const message = {
      id: { _serialized: raw.key.id || '' },
      from,
      remoteJidAlt: raw.key.remoteJidAlt || '',
      author: raw.key.participant || raw.participant || (raw.key.fromMe ? this.info?.wid?._serialized || from : from),
      authorAlt: raw.key.participantAlt || '',
      fromMe: raw.key.fromMe === true,
      body: String(body),
      caption: String(body),
      type,
      hasImage: type === 'imageMessage',
      mediaMimeType: mimeType || (type === 'imageMessage' ? 'image/jpeg' : ''),
      downloadMedia: type === 'imageMessage' ? async () => downloadMediaMessage(
        raw, 'buffer', {}, {
          logger: whatsappLogger,
          reuploadRequest: this.socket?.updateMediaMessage
            ? message => this.socket.updateMediaMessage(message)
            : undefined
        }
      ) : undefined,
      timestamp: Number(raw.messageTimestamp) || Math.floor(Date.now() / 1000),
      mentionedIds: context.mentionedJid || [],
      hasQuotedMsg: Boolean(quoted),
      _data: {
        notifyName: raw.pushName || '',
        quotedMsg: quoted ? { body: quoted.body, fromMe: quotedFromMe, id: { fromMe: quotedFromMe } } : null
      },
      getQuotedMessage: async () => quoted ? { body: quoted.body, fromMe: quotedFromMe } : null,
      getChat: () => this.getChatById(from),
      reply: text => this.sendMessage(from, text, { quoted: raw })
    };
    return message;
  }

  // Cocokkan mention dengan identitas akun, termasuk pasangan nomor dan LID WhatsApp.
  async isOwnMention(mentionedIds = [], extraOwnIds = []) {
    const socket = this.socket;
    const ownIds = [
      this.info?.wid?._serialized,
      socket?.user?.id,
      socket?.user?.lid,
      ...extraOwnIds
    ].map(normalizeJid).filter(Boolean);
    const mentions = mentionedIds.map(normalizeJid).filter(Boolean);
    return hasMatchingIdentity(ownIds, mentions, socket?.signalRepository?.lidMapping, { resolveRight: true });
  }

  async getGroupParticipantIds(groupId) {
    const cached = this.groupMembersCache.get(groupId);
    if (cached && (Date.now() - cached.fetchedAt) < this.groupMembersCacheMs) {
      return cached.ids;
    }
    const metadata = await this.socket.groupMetadata(groupId);
    const ids = [...new Set((metadata?.participants || [])
      .flatMap(participant => [participant?.id, participant?.lid, participant?.phoneNumber])
      .map(normalizeParticipantJid)
      .filter(Boolean))];
    this.groupMembersCache.set(groupId, { fetchedAt: Date.now(), ids });
    return ids;
  }

  async isGroupMember(groupId, candidateIds = []) {
    if (!this.socket || !groupId?.endsWith('@g.us')) return false;
    const senderIds = [...new Set(candidateIds.map(normalizeParticipantJid).filter(Boolean))];
    if (!senderIds.length) return false;
    try {
      const participantIds = await this.getGroupParticipantIds(groupId);
      return await hasMatchingIdentity(senderIds, participantIds, this.socket?.signalRepository?.lidMapping);
    } catch (error) {
      console.warn('Gagal memeriksa keanggotaan grup WhatsApp:', error?.message || error);
      return false;
    }
  }

  async sendMessage(chatId, text, options = {}) {
    if (!this.socket) throw new Error('WhatsApp belum terhubung.');
    const mentionAll = options.extra?.nonJidMentions === 1;
    const mentions = Array.isArray(options.mentions) && options.mentions.length ? options.mentions : null;
    const sent = await this.socket.sendMessage(
      chatId,
      { text: String(text), ...(mentionAll ? { mentionAll: true } : {}), ...(mentions ? { mentions } : {}) },
      options.quoted ? { quoted: options.quoted } : {}
    );
    if (sent) this.emit('message_create', this.normalizeMessage(sent));
    return sent;
  }

  async sendTyping(chatId) {
    if (!this.socket || !chatId) return;
    try { await this.socket.sendPresenceUpdate('composing', chatId); }
    catch { /* Abaikan error presence jika koneksi sedang sibuk */ }
  }

  async clearTyping(chatId) {
    if (!this.socket || !chatId) return;
    try { await this.socket.sendPresenceUpdate('paused', chatId); }
    catch { /* Abaikan error presence jika koneksi sedang sibuk */ }
  }

  async getChatById(chatId) {
    const metadata = await this.socket.groupMetadata(chatId);
    return { name: metadata.subject || chatId, groupMetadata: metadata };
  }

  async destroy() {
    this.destroyed = true;
    this.connectSequence += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.groupMembersCache.clear();
    this.socket?.end(new Error('Sesi dihentikan oleh AiBot.'));
    this.socket = null;
  }

  async logout() {
    this.destroyed = true;
    this.connectSequence += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.groupMembersCache.clear();
    try { await this.socket?.logout(); }
    finally { this.socket?.end(new Error('Akun dilepas dari AiBot.')); this.socket = null; }
  }
}
