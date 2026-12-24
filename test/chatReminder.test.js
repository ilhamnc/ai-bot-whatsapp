import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-chat-rem-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
if (!process.env.DATA_ENCRYPTION_KEY) {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 31).toString('base64');
}

const [
  { isReminderCreationIntent, matchConfirmationChoice, parseReminderRequest },
  { createBotSettingsModel },
  { createReminderModel },
  { registerMessageRoutes },
  { closeChatHistoryDatabase }
] = await Promise.all([
  import('../src/services/chatReminderService.js'),
  import('../src/models/botSettingsModel.js'),
  import('../src/models/reminderModel.js'),
  import('../src/controllers/messageController.js'),
  import('../src/models/chatHistoryModel.js')
]);

test.after(async () => {
  closeChatHistoryDatabase();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('parseReminderRequest mengenali waktu absolut, relatif, dan teks pengingat', () => {
  assert.equal(isReminderCreationIntent('ingetin aku jam 19.00 buat kumpul laporan'), true);
  assert.equal(isReminderCreationIntent('apa itu reminder?'), false);

  const abs = parseReminderRequest('ingetin aku jam 19.30 buat kumpul laporan', 'Asia/Jakarta');
  assert.equal(abs.missingTime, false);
  assert.equal(abs.hour, 19);
  assert.equal(abs.minute, 30);
  assert.match(abs.text, /Kumpul laporan/i);

  const rel = parseReminderRequest('tolong ingetin 15 menit lagi matikan kompor', 'Asia/Jakarta');
  assert.equal(rel.missingTime, false);
  assert.match(rel.text, /Matikan kompor/i);

  const noTime = parseReminderRequest('ingetin aku beli kopi', 'Asia/Jakarta');
  assert.equal(noTime.missingTime, true);

  const timeFirst = parseReminderRequest('15.14 ingetin makan', 'Asia/Jakarta');
  assert.equal(timeFirst.missingTime, false);
  assert.equal(timeFirst.hour, 15);
  assert.equal(timeFirst.minute, 14);
  assert.equal(timeFirst.text, 'Makan');

  // Uji typo dan bahasa gaul untuk konfirmasi pengingat
  assert.equal(matchConfirmationChoice('sekali saj'), 'once');
  assert.equal(matchConfirmationChoice('skli ajah'), 'once');
  assert.equal(matchConfirmationChoice('hari ini aja doang'), 'once');
  assert.equal(matchConfirmationChoice('yg 1'), 'once');
  assert.equal(matchConfirmationChoice('prmanen'), 'daily');
  assert.equal(matchConfirmationChoice('tiap hr aja'), 'daily');
  assert.equal(matchConfirmationChoice('rutinan terus'), 'daily');
  assert.equal(matchConfirmationChoice('senin sampe jumat'), 'weekdays');
  assert.equal(matchConfirmationChoice('hari kerja aja'), 'weekdays');
  assert.equal(matchConfirmationChoice('gajadi deh'), 'cancel');
  assert.equal(matchConfirmationChoice('gausah'), 'cancel');
  assert.equal(matchConfirmationChoice('btl'), 'cancel');
});

test('alur chat interaktif: buat pengingat sekali saja (otomatis hapus setelah kirim) dan permanen', async () => {
  const tenantState = path.join(tmpRoot, 'tenant-state');
  const tenantAuth = path.join(tmpRoot, 'tenant-auth');
  const botSettingsModel = createBotSettingsModel({ stateDir: tenantState, authDir: tenantAuth });
  const fakeAi = {
    runAiJob: fn => fn(),
    generateWithFallback: async () => { throw new Error('skip ai in unit test'); },
    hasAnyApiKey: () => false,
    isAllModelsDailyLimited: () => false
  };
  const reminderModel = createReminderModel({ stateDir: tenantState, botSettingsModel, aiService: fakeAi });

  botSettingsModel.registerGroupFromCommand('1203637777@g.us', 'Grup Proyek');
  botSettingsModel.updateGroupSettings({ privateChatMode: 'all', privateChatWhitelist: [] });

  const client = new EventEmitter();
  const sentMessages = [];
  client.sendMessage = async (to, text) => { sentMessages.push({ to, text }); };

  let syncCount = 0;
  const tenant = {
    userId: 'test-user',
    botSettingsModel,
    reminderModel,
    aiService: fakeAi,
    connectionManager: { syncSchedules: () => { syncCount += 1; } }
  };
  registerMessageRoutes(client, () => true, tenant);

  const emitMsg = async ({ from, author, body }) => {
    const replies = [];
    client.emit('message', {
      id: { _serialized: `m-${Math.random()}` },
      from,
      author: author || from,
      fromMe: false,
      body,
      hasImage: false,
      mentionedIds: [],
      hasQuotedMsg: false,
      _data: { notifyName: 'Budi' },
      reply: async text => { replies.push(text); }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    return replies;
  };

  // 1. User chat di DM minta buat reminder -> bot bertanya sekali saja / permanen
  const dmAsk = await emitMsg({ from: '628123456@s.whatsapp.net', body: 'ingetin aku jam 20.00 belajar ujian' });
  assert.equal(dmAsk.length, 1);
  assert.match(dmAsk[0], /sekali ini saja/i);
  assert.match(dmAsk[0], /permanen/i);

  // 2. User balas "1" (sekali saja) -> tersimpan sebagai pengingat pribadi sekali saja
  const dmConfirm = await emitMsg({ from: '628123456@s.whatsapp.net', body: '1' });
  assert.equal(dmConfirm.length, 1);
  assert.match(dmConfirm[0], /sekali saja/i);
  assert.equal(syncCount, 1);

  const listAfterOnce = reminderModel.getReminders();
  assert.equal(listAfterOnce.length, 1);
  assert.equal(listAfterOnce[0].oneTime, true);
  assert.equal(listAfterOnce[0].targetChatId, '628123456@s.whatsapp.net');

  // 3. Saat pengingat sekali saja dikirim, otomatis terhapus
  const delivered = await reminderModel.sendScheduledReminder(client, true, listAfterOnce[0].id);
  assert.equal(delivered, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, '628123456@s.whatsapp.net');
  assert.equal(reminderModel.getReminders().length, 0);

  // 4. Anggota di grup minta buat reminder -> bot tanya -> balas "2" (permanen tiap hari)
  const grpAsk = await emitMsg({
    from: '1203637777@g.us',
    author: '628999@s.whatsapp.net',
    body: '@AiBot ingetin jam 09.00 standup pagi'
  });
  assert.equal(grpAsk.length, 1);
  assert.match(grpAsk[0], /Konfirmasi Pengingat/);

  const grpConfirm = await emitMsg({
    from: '1203637777@g.us',
    author: '628999@s.whatsapp.net',
    body: '2'
  });
  assert.equal(grpConfirm.length, 1);
  assert.match(grpConfirm[0], /permanen/i);
  const groupReminders = reminderModel.getReminders();
  assert.equal(groupReminders.length, 1);
  assert.equal(groupReminders[0].oneTime, false);
  assert.equal(groupReminders[0].targetChatId, '');
  assert.deepEqual(groupReminders[0].cronExpressions, ['0 9 * * *']);

  // 5. Anggota bisa cek !reminderku dan hapus dengan !hapusreminder 1
  const listReply = await emitMsg({ from: '1203637777@g.us', author: '628999@s.whatsapp.net', body: '!reminderku' });
  assert.match(listReply[0], /Standup pagi/i);

  const delReply = await emitMsg({ from: '1203637777@g.us', author: '628999@s.whatsapp.net', body: '!hapusreminder 1' });
  assert.match(delReply[0], /berhasil dihapus/i);
  assert.equal(reminderModel.getReminders().length, 0);
});
