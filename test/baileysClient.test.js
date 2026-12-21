import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { BaileysClient, isDirectChatJid } from '../src/services/baileysClient.js';

function createFakeSocketFactory() {
  const calls = [];
  const sockets = [];
  const makeSocket = config => {
    calls.push(config);
    const ev = new EventEmitter();
    const socket = { ev, user: null, ended: false, end: () => { socket.ended = true; } };
    sockets.push(socket);
    return socket;
  };
  return { makeSocket, calls, sockets };
}

test('pesan grup dan balasan ke bot dinormalisasi untuk controller', async () => {
  const client = new BaileysClient('test', '.wa_auth');
  client.info = { wid: { _serialized: '628123@s.whatsapp.net', user: '628123' } };
  client.socket = { user: { lid: '12345@lid' }, groupMetadata: async () => ({ subject: 'Tim' }) };
  const raw = {
    key: { id: 'ABC', remoteJid: '120363@g.us', participant: '98765@lid', participantAlt: '628987@s.whatsapp.net', fromMe: false },
    pushName: 'Rani', messageTimestamp: 123,
    message: { extendedTextMessage: {
      text: 'Tes', contextInfo: {
        participant: '12345@lid', mentionedJid: ['12345@lid'],
        quotedMessage: { conversation: 'Jawaban bot' }
      }
    } }
  };
  const message = client.normalizeMessage(raw);
  assert.equal(message.from, '120363@g.us');
  assert.equal(message.author, '98765@lid');
  assert.equal(message.authorAlt, '628987@s.whatsapp.net');
  assert.equal(message.body, 'Tes');
  assert.deepEqual(message.mentionedIds, ['12345@lid']);
  assert.equal(message.hasQuotedMsg, true);
  assert.deepEqual(await message.getQuotedMessage(), { body: 'Jawaban bot', fromMe: true });
  assert.equal((await message.getChat()).name, 'Tim');
});

test('pengiriman @all dan reply diteruskan ke Baileys', async () => {
  const client = new BaileysClient('test', '.wa_auth');
  let sentContent;
  let sentOptions;
  client.socket = {
    sendMessage: async (_jid, content, options) => {
      sentContent = content;
      sentOptions = options;
      return { key: { id: 'SENT', remoteJid: '120363@g.us', fromMe: true }, message: { conversation: content.text } };
    }
  };
  let archived = 0;
  client.on('message_create', () => archived++);
  const quoted = { key: { id: 'OLD' }, message: { conversation: 'halo' } };
  await client.sendMessage('120363@g.us', 'Halo @all', { extra: { nonJidMentions: 1 }, quoted });
  assert.deepEqual(sentContent, { text: 'Halo @all', mentionAll: true });
  assert.deepEqual(sentOptions, { quoted });
  assert.equal(archived, 1);
});

test('BaileysClient memakai versi WA Web terbaru dan menyegarkannya saat 405', async () => {
  const { makeSocket, calls, sockets } = createFakeSocketFactory();
  let waFetchCount = 0;
  let baileysFetchCount = 0;
  const client = new BaileysClient('test', '.wa_auth', {
    makeSocket,
    reconnectDelayMs: 10,
    fetchWaWebVersion: async () => {
      waFetchCount += 1;
      if (waFetchCount === 1) return { version: [2, 3000, 1043857760], isLatest: false };
      return { version: [2, 3000, 1056877668], isLatest: true };
    },
    fetchBaileysVersion: async () => {
      baileysFetchCount += 1;
      return { version: [2, 3000, 1056491763], isLatest: true };
    }
  });
  client.authState = { creds: {}, keys: {} };
  client.saveCreds = () => {};

  const events = [];
  client.on('connecting', () => events.push('connecting'));
  client.on('disconnected', reason => events.push(`disconnected:${reason}`));
  client.on('qr', qr => events.push(`qr:${qr}`));

  await client.connect();
  assert.equal(waFetchCount, 1);
  assert.equal(baileysFetchCount, 1);
  assert.deepEqual(calls[0].version, [2, 3000, 1056491763]);

  // Simulasikan penolakan versi 405 agar klien menyegarkan versi WA Web saat reconnect.
  sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 405 } } }
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(waFetchCount, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].version, [2, 3000, 1056877668]);

  sockets[1].ev.emit('connection.update', { qr: 'qr-baru' });
  assert.deepEqual(events, ['connecting', 'disconnected:405', 'connecting', 'qr:qr-baru']);
  await client.destroy();
});

test('BaileysClient melakukan restart cepat tanpa status putus saat restartRequired (515)', async () => {
  const { makeSocket, calls, sockets } = createFakeSocketFactory();
  const client = new BaileysClient('test', '.wa_auth', {
    makeSocket,
    restartDelayMs: 10,
    fetchWaWebVersion: async () => ({ version: [2, 3000, 1056877668], isLatest: true }),
    fetchBaileysVersion: async () => ({ version: [2, 3000, 1056491763], isLatest: true })
  });
  client.authState = { creds: {}, keys: {} };
  client.saveCreds = () => {};

  const events = [];
  client.on('connecting', () => events.push('connecting'));
  client.on('disconnected', reason => events.push(`disconnected:${reason}`));
  client.on('ready', () => events.push('ready'));

  await client.connect();
  sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } }
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(calls.length, 2);
  sockets[1].user = { id: '628123:1@s.whatsapp.net' };
  sockets[1].ev.emit('connection.update', { connection: 'open' });

  assert.equal(events.some(event => event.startsWith('disconnected')), false);
  assert.deepEqual(events, ['connecting', 'connecting', 'connecting', 'ready']);
  await client.destroy();
});

test('isDirectChatJid mengenali JID private chat dan mengabaikan grup/status', () => {
  assert.equal(isDirectChatJid('628123@s.whatsapp.net'), true);
  assert.equal(isDirectChatJid('628123@c.us'), true);
  assert.equal(isDirectChatJid('987654@lid'), true);
  assert.equal(isDirectChatJid('120363@g.us'), false);
  assert.equal(isDirectChatJid('status@broadcast'), false);
});

test('BaileysClient.isGroupMember mencocokkan PN/LID, memakai cache, dan mereset saat ada pembaruan grup', async () => {
  const { makeSocket, sockets } = createFakeSocketFactory();
  let metadataCalls = 0;
  let currentParticipants = [
    { id: '111222@lid', phoneNumber: '628111@s.whatsapp.net' },
    { id: '628222@s.whatsapp.net' }
  ];
  const client = new BaileysClient('test', '.wa_auth', {
    makeSocket,
    fetchWaWebVersion: async () => ({ version: [2, 3000, 1056877668], isLatest: true }),
    fetchBaileysVersion: async () => ({ version: [2, 3000, 1056491763], isLatest: true })
  });
  client.authState = { creds: {}, keys: {} };
  client.saveCreds = () => {};

  await client.connect();
  sockets[0].groupMetadata = async () => {
    metadataCalls += 1;
    return { subject: 'Tim', participants: currentParticipants };
  };
  sockets[0].signalRepository = {
    lidMapping: {
      getPNForLID: async lid => (lid === '333444@lid' ? '628222@s.whatsapp.net' : null),
      getLIDForPN: async () => null
    }
  };

  assert.equal(await client.isGroupMember('120363@g.us', ['628111@s.whatsapp.net']), true);
  assert.equal(await client.isGroupMember('120363@g.us', ['111222@lid']), true);
  assert.equal(await client.isGroupMember('120363@g.us', ['333444@lid']), true);
  assert.equal(await client.isGroupMember('120363@g.us', ['628999@s.whatsapp.net']), false);
  assert.equal(metadataCalls, 1);

  currentParticipants = [...currentParticipants, { id: '628999@s.whatsapp.net' }];
  sockets[0].ev.emit('group-participants.update', { id: '120363@g.us' });
  assert.equal(await client.isGroupMember('120363@g.us', ['628999@s.whatsapp.net']), true);
  assert.equal(metadataCalls, 2);

  const normalizedDm = client.normalizeMessage({
    key: { id: 'DM1', remoteJid: '111222@lid', remoteJidAlt: '628111@s.whatsapp.net', fromMe: false },
    pushName: 'Rani',
    messageTimestamp: 123,
    message: { conversation: 'Halo' }
  });
  assert.equal(normalizedDm.remoteJidAlt, '628111@s.whatsapp.net');
  await client.destroy();
});

test('BaileysClient mengabaikan status@broadcast dan mencoba reconnect saat badSession (500)', async () => {
  const { makeSocket, calls, sockets } = createFakeSocketFactory();
  const client = new BaileysClient('test', '.wa_auth', {
    makeSocket,
    reconnectDelayMs: 10,
    fetchWaWebVersion: async () => ({ version: [2, 3000, 1056877668], isLatest: true }),
    fetchBaileysVersion: async () => ({ version: [2, 3000, 1056491763], isLatest: true })
  });
  client.authState = { creds: {}, keys: {} };
  client.saveCreds = () => {};

  const events = [];
  client.on('disconnected', reason => events.push(`disconnected:${reason}`));
  client.on('auth_failure', reason => events.push(`auth_failure:${reason}`));

  await client.connect();
  assert.equal(calls[0].shouldIgnoreJid('status@broadcast'), true);
  assert.equal(calls[0].shouldIgnoreJid('120363@g.us'), false);

  sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.badSession } } }
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(calls.length, 2);
  assert.deepEqual(events, ['disconnected:500']);
  await client.destroy();
});
