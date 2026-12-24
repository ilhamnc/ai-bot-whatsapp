import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-dm-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
if (!process.env.DATA_ENCRYPTION_KEY) {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
}
if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
  process.env.GROQ_API_KEY = 'test-key-for-unit-tests';
}

const [
  { getGroupSettings, isPrivateChatEnabled, registerGroupFromCommand, updateGroupSettings },
  { registerMessageRoutes },
  { closeChatHistoryDatabase }
] = await Promise.all([
  import('../src/models/botSettingsModel.js'),
  import('../src/controllers/messageController.js'),
  import('../src/models/chatHistoryModel.js')
]);

test.after(async () => {
  closeChatHistoryDatabase();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('toggle privateChatEnabled tersimpan per grup dan tidak ter-reset saat grup diperbarui', () => {
  assert.equal(isPrivateChatEnabled(), false);
  registerGroupFromCommand('1203630001@g.us', 'Grup Utama');
  const updated = updateGroupSettings({ privateChatEnabled: true });
  assert.equal(updated.privateChatEnabled, true);
  assert.equal(updated.targetId, '1203630001@g.us');
  assert.equal(isPrivateChatEnabled(), true);

  // Memperbarui target/locked tanpa mengirim privateChatEnabled tetap menjaga nilai toggle.
  const preserved = updateGroupSettings({ targetId: '1203630001@g.us', locked: true });
  assert.equal(preserved.privateChatEnabled, true);
  assert.equal(preserved.locked, true);
  assert.equal(getGroupSettings().privateChatEnabled, true);
});

test('messageController mengabaikan DM non-anggota dan DM saat toggle nonaktif', async () => {
  const client = new EventEmitter();
  const groupMembers = new Set(['628111@s.whatsapp.net']);
  let membershipChecks = 0;
  client.isGroupMember = async (_groupId, candidateIds) => {
    membershipChecks += 1;
    return candidateIds.some(id => groupMembers.has(id));
  };
  registerMessageRoutes(client, () => true);

  const replies = [];
  const sendDm = async (from, body) => {
    const messageReplies = [];
    client.emit('message', {
      id: { _serialized: `id-${Math.random()}` },
      from,
      remoteJidAlt: '',
      author: from,
      authorAlt: '',
      fromMe: false,
      body,
      hasImage: false,
      mentionedIds: [],
      hasQuotedMsg: false,
      reply: async text => {
        messageReplies.push(text);
        replies.push({ from, text });
      }
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    return messageReplies;
  };

  registerGroupFromCommand('1203630002@g.us', 'Grup Tes');
  updateGroupSettings({ targetId: '1203630002@g.us', locked: false, privateChatEnabled: false });

  // Saat toggle nonaktif, DM dari anggota sekalipun harus diabaikan.
  assert.deepEqual(await sendDm('628111@s.whatsapp.net', '!help'), []);
  assert.equal(membershipChecks, 0);

  // Saat toggle aktif, nomor di luar grup tetap diam tanpa balasan.
  updateGroupSettings({ privateChatEnabled: true });
  assert.deepEqual(await sendDm('628999@s.whatsapp.net', '!help'), []);
  assert.equal(membershipChecks, 1);

  // Anggota grup target aktif mendapat respons (tanpa memanggil LLM eksternal lewat !help).
  const memberReplies = await sendDm('628111@s.whatsapp.net', '!help');
  assert.equal(memberReplies.length, 1);
  assert.match(memberReplies[0], /AiBot WhatsApp/);
  assert.equal(membershipChecks, 2);

  // Perintah khusus grup seperti !idgrup tidak mendaftarkan DM sebagai grup.
  const idGrupReplies = await sendDm('628111@s.whatsapp.net', '!idgrup');
  assert.equal(idGrupReplies.length, 1);
  assert.match(idGrupReplies[0], /hanya dapat digunakan di dalam grup/i);

  // Mode DM langsung (all) tanpa grup target + whitelist nomor (format 08 otomatis jadi 628).
  const dmAllSettings = updateGroupSettings({
    targetId: '',
    locked: false,
    privateChatMode: 'all',
    privateChatWhitelist: '08123456789\n628555000111'
  });
  assert.equal(dmAllSettings.privateChatMode, 'all');
  assert.deepEqual(dmAllSettings.privateChatWhitelist, ['628123456789', '628555000111']);

  // Nomor yang tidak ada di whitelist diabaikan diam-diam.
  assert.deepEqual(await sendDm('628999888777@s.whatsapp.net', '!help'), []);

  // Nomor yang ada di whitelist langsung dibalas walau tanpa grup target.
  const whitelistedReplies = await sendDm('628123456789@s.whatsapp.net', '!help');
  assert.equal(whitelistedReplies.length, 1);
  assert.match(whitelistedReplies[0], /AiBot WhatsApp/);

  // Jika whitelist kosong di mode 'all', semua nomor DM dilayani.
  updateGroupSettings({ privateChatMode: 'all', privateChatWhitelist: [] });
  const openReplies = await sendDm('628999888777@s.whatsapp.net', '!help');
  assert.equal(openReplies.length, 1);
});
