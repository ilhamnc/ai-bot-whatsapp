import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-backup-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
if (!process.env.DATA_ENCRYPTION_KEY) {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
}
if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
  process.env.GROQ_API_KEY = 'test-key-for-unit-tests';
}

const [
  { handleDashboardRequest },
  { getReminders, getPrayerReminderSettings, state },
  { getGroupSettings },
  { getAiStyleSettings },
  { closeChatHistoryDatabase }
] = await Promise.all([
  import('../src/controllers/dashboardController.js'),
  import('../src/models/reminderModel.js'),
  import('../src/models/botSettingsModel.js'),
  import('../src/models/aiStyleModel.js'),
  import('../src/models/chatHistoryModel.js')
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
  let headers = {};
  let rawBody = '';
  const response = {
    writeHead(status, hdrs = {}) {
      statusCode = status;
      headers = hdrs;
    },
    end(chunk = '') {
      rawBody += String(chunk);
    }
  };
  let synced = 0;
  await handleDashboardRequest(request, response, () => { synced += 1; }, () => ({ status: 'disconnected' }), { isReady: () => false });
  return { statusCode, headers, rawBody, json: rawBody ? JSON.parse(rawBody) : null, synced };
}

test('ekspor dan impor backup memulihkan reminder, shalat, gaya AI, dan grup', async () => {
  const backup = {
    format: 'aibot-whatsapp-backup',
    version: 1,
    globallyEnabled: false,
    reminders: [
      { name: 'Standup', cron: '0 9 * * 1-5', cronExpressions: ['0 9 * * 1-5'], text: 'Waktunya standup @all', enabled: true },
      { name: 'Pulang', cron: '0 17 * * 1-5', cronExpressions: ['0 17 * * 1-5'], text: 'Waktunya pulang', enabled: false }
    ],
    prayerReminder: {
      enabled: true,
      city: 'Bandung',
      country: 'Indonesia',
      timezone: 'Asia/Jakarta',
      enabledPrayers: ['Fajr', 'Dhuhr'],
      messages: { Fajr: 'Subuh yuk', Dhuhr: 'Dzuhur yuk', Asr: '', Maghrib: '', Isha: '' }
    },
    aiStyle: { styleInstruction: 'Ringkas dan sopan.' },
    groupSettings: {
      targetId: '120363414724962264@g.us',
      locked: true,
      privateChatEnabled: true,
      history: [{ id: '120363414724962264@g.us', name: 'TESTING BOT', lastSeenAt: '2026-12-20T10:00:00.000Z' }]
    }
  };

  const imported = await callDashboard('POST', '/api/backup/import', { mode: 'replace', backup });
  assert.equal(imported.statusCode, 200);
  assert.equal(imported.synced, 1);
  assert.equal(imported.json.imported.reminders, 2);
  assert.equal(state.enabled, false);
  assert.equal(getReminders().length, 2);
  assert.equal(getPrayerReminderSettings().city, 'Bandung');
  assert.equal(getAiStyleSettings().styleInstruction, 'Ringkas dan sopan.');
  assert.equal(getGroupSettings().targetId, '120363414724962264@g.us');
  assert.equal(getGroupSettings().locked, true);
  assert.equal(getGroupSettings().privateChatEnabled, true);

  const exported = await callDashboard('GET', '/api/backup/export');
  assert.equal(exported.statusCode, 200);
  assert.match(exported.headers['content-disposition'], /attachment; filename="aibot-backup-.*\.json"/);
  assert.equal(exported.json.format, 'aibot-whatsapp-backup');
  assert.equal(exported.json.reminders.length, 2);
  assert.equal(exported.json.globallyEnabled, false);
  assert.equal(exported.json.prayerReminder.city, 'Bandung');
  assert.equal(exported.json.aiStyle.styleInstruction, 'Ringkas dan sopan.');
  assert.equal(exported.json.groupSettings.targetId, '120363414724962264@g.us');
});

test('impor menolak format salah dan mode merge menambah reminder secara atomik', async () => {
  const bad = await callDashboard('POST', '/api/backup/import', { mode: 'replace', backup: { format: 'wrong' } });
  assert.equal(bad.statusCode, 400);

  const beforeCount = getReminders().length;
  const badReminder = await callDashboard('POST', '/api/backup/import', {
    mode: 'merge',
    backup: {
      format: 'aibot-whatsapp-backup',
      reminders: [
        { name: 'Valid', cronExpressions: ['30 8 * * 1-5'], text: 'Oke', enabled: true },
        { name: 'Invalid', cronExpressions: ['bukan-cron'], text: 'Gagal', enabled: true }
      ]
    }
  });
  assert.equal(badReminder.statusCode, 400);
  assert.equal(getReminders().length, beforeCount);

  const merged = await callDashboard('POST', '/api/backup/import', {
    mode: 'merge',
    backup: {
      format: 'aibot-whatsapp-backup',
      reminders: [
        { name: 'Tambahan', cronExpressions: ['30 8 * * 1-5'], text: 'Pagi!', enabled: true }
      ]
    }
  });
  assert.equal(merged.statusCode, 200);
  assert.equal(getReminders().length, beforeCount + 1);
});
