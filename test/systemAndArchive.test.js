import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-sys-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
process.env.BACKUP_DIR = path.join(tmpRoot, 'backups');
process.env.CHAT_HISTORY_TTL_DAYS = '120';
if (!process.env.DATA_ENCRYPTION_KEY) {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64');
}
if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
  process.env.GROQ_API_KEY = 'test-key-for-unit-tests';
}

const [
  { handleDashboardRequest },
  { registerGroupFromCommand },
  { archiveWhatsAppMessage, closeChatHistoryDatabase, getChatHistoryRetentionDays, searchGroupChatHistory },
  { getBackupStatus, runAutoBackup },
  { getProjectKnowledgeContext }
] = await Promise.all([
  import('../src/controllers/dashboardController.js'),
  import('../src/models/botSettingsModel.js'),
  import('../src/models/chatHistoryModel.js'),
  import('../src/services/autoBackupService.js'),
  import('../src/services/projectKnowledgeService.js')
]);

test.after(async () => {
  closeChatHistoryDatabase();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function callDashboard(method, url, body = undefined) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const request = Readable.from(payload ? [payload] : []);
  request.method = method;
  request.url = url;
  request.headers = { 'content-type': 'application/json' };
  let statusCode = 0;
  let rawBody = '';
  const response = {
    writeHead(status) { statusCode = status; },
    end(chunk = '') { rawBody += String(chunk); }
  };
  await handleDashboardRequest(request, response, () => {}, () => ({ status: 'disconnected' }), { isReady: () => false });
  return { statusCode, json: rawBody ? JSON.parse(rawBody) : null };
}

test('retensi riwayat chat menghormati CHAT_HISTORY_TTL_DAYS dan pencarian arsip bekerja', () => {
  assert.equal(getChatHistoryRetentionDays(), 120);
  const groupId = '1203639991@g.us';
  registerGroupFromCommand(groupId, 'Grup Arsip');
  archiveWhatsAppMessage({
    id: { _serialized: 'msg-1' },
    from: groupId,
    author: '628111@s.whatsapp.net',
    body: 'Besok rapat evaluasi magang jam sepuluh pagi',
    timestamp: Math.floor(Date.now() / 1000) - 120,
    _data: { notifyName: 'Budi' }
  }, groupId);
  archiveWhatsAppMessage({
    id: { _serialized: 'msg-2' },
    from: groupId,
    author: '628222@s.whatsapp.net',
    body: 'Siap, nanti saya kirim slide presentasi',
    timestamp: Math.floor(Date.now() / 1000) - 60,
    _data: { notifyName: 'Ani' }
  }, groupId);

  const search = searchGroupChatHistory(groupId, 'evaluasi magang', 10);
  assert.equal(search.messages.length, 1);
  assert.match(search.messages[0].content, /evaluasi magang/);
  assert.equal(search.messages[0].senderName, 'Budi');
});

test('backup snapshot, API status server, dan pencarian arsip dashboard berjalan normal', async () => {
  const snapshot = runAutoBackup();
  assert.ok(snapshot.files.includes('chat-history.sqlite'));
  assert.ok(snapshot.totalBytes > 0);
  const status = getBackupStatus();
  assert.equal(status.count, 1);

  const sysRes = await callDashboard('GET', '/api/system/status');
  assert.equal(sysRes.statusCode, 200);
  assert.equal(sysRes.json.archive.retentionDays, 120);
  assert.equal(sysRes.json.archive.messageCount, 2);
  assert.ok(sysRes.json.memory.totalBytes > 0);
  assert.equal(sysRes.json.backup.count, 1);

  const histRes = await callDashboard('GET', '/api/history/search?q=presentasi&limit=10');
  assert.equal(histRes.statusCode, 200);
  assert.equal(histRes.json.messages.length, 1);
  assert.match(histRes.json.messages[0].content, /slide presentasi/);

  const snapRes = await callDashboard('POST', '/api/backup/snapshot', {});
  assert.equal(snapRes.statusCode, 200);
  assert.equal(snapRes.json.success, true);
});

test('knowledge folder tambahan di BOT_STATE_DIR/knowledge ikut dibaca AI', async () => {
  const knowledgeDir = path.join(process.env.BOT_STATE_DIR, 'knowledge');
  await fs.mkdir(knowledgeDir, { recursive: true });
  await fs.writeFile(path.join(knowledgeDir, 'sop-magang.md'), 'Laporan harian dikumpulkan maksimal pukul 15:10 WIB.');

  const context = getProjectKnowledgeContext('jam berapa deadline laporan harian magang?');
  assert.match(context, /sop-magang\.md/);
  assert.match(context, /15:10 WIB/);
});
