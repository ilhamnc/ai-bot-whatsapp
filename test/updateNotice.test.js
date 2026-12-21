import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-update-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
if (!process.env.DATA_ENCRYPTION_KEY) {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');
}
if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
  process.env.GROQ_API_KEY = 'test-key-for-unit-tests';
}

const { buildFallbackUpdateMessage, notifyGroupIfUpdated } = await import('../src/services/updateNoticeService.js');

test.after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('notifyGroupIfUpdated mencatat baseline pertama, melewati commit sama, dan mengirim versi AI saat commit berubah', async () => {
  const sent = [];
  const client = {
    sendMessage: async (groupId, text) => {
      sent.push({ groupId, text });
    }
  };

  // Run pertama hanya menyimpan baseline tanpa mengirim spam ke grup.
  const first = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'aaa1111', subjects: ['[ADD] fitur awal'] }
  });
  assert.equal(first.sent, false);
  assert.equal(first.reason, 'initialized');
  assert.equal(sent.length, 0);

  // Restart biasa dengan commit sama tidak mengirim pesan.
  const same = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'aaa1111', subjects: ['[ADD] fitur awal'] }
  });
  assert.equal(same.sent, false);
  assert.equal(same.reason, 'unchanged');
  assert.equal(sent.length, 0);

  // Jika grup target belum dipilih, jangan tandai commit sudah diumumkan.
  const notReady = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '',
    currentInfo: { commit: 'bbb2222', subjects: ['[ADD] ekspor/impor backup reminder dan pengaturan'] }
  });
  assert.equal(notReady.sent, false);
  assert.equal(notReady.reason, 'not_ready');
  assert.equal(sent.length, 0);

  // Saat siap dengan commit baru, kirim hasil parafrase AI.
  const announced = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'bbb2222', subjects: ['[ADD] ekspor/impor backup reminder dan pengaturan'] },
    subjects: ['[ADD] ekspor/impor backup reminder dan pengaturan'],
    rewriteFn: async () => '✨ *AiBot Makin Praktis!*\nSekarang kamu bisa menyimpan dan memulihkan semua reminder serta pengaturan grup dengan mudah.'
  });
  assert.equal(announced.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].groupId, '1203630001@g.us');
  assert.match(sent[0].text, /Makin Praktis/);

  // Setelah diumumkan, commit yang sama tidak dikirim ulang.
  const after = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'bbb2222', subjects: ['[ADD] ekspor/impor backup reminder dan pengaturan'] }
  });
  assert.equal(after.sent, false);
  assert.equal(after.reason, 'unchanged');
  assert.equal(sent.length, 1);
});

test('notifyGroupIfUpdated memakai fallback ramah saat AI gagal dan menghormati disable flag', async () => {
  const sent = [];
  const client = {
    sendMessage: async (groupId, text) => {
      sent.push({ groupId, text });
    }
  };

  const disabled = await notifyGroupIfUpdated(client, () => true, {
    enabled: false,
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'ccc3333', subjects: ['[FIX] perbaiki balasan grup'] }
  });
  assert.equal(disabled.sent, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(sent.length, 0);

  const fallbackResult = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'ccc3333', subjects: ['[FIX] perbaiki balasan grup'] },
    subjects: ['[FIX] perbaiki balasan grup'],
    rewriteFn: async () => { throw new Error('quota habis'); }
  });
  assert.equal(fallbackResult.sent, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /perbaiki balasan grup/);
  assert.doesNotMatch(sent[0].text, /\[FIX\]/);

  const multiFallback = buildFallbackUpdateMessage(['[ADD] fitur A', '[UP] fitur B', '[UP] rapikan tampilan dashboard']);
  assert.match(multiFallback, /- fitur A/);
  assert.match(multiFallback, /- fitur B/);
  assert.doesNotMatch(multiFallback, /dashboard/i);

  const skipped = await notifyGroupIfUpdated(client, () => true, {
    targetGroup: '1203630001@g.us',
    currentInfo: { commit: 'ddd4444', subjects: ['[UP] rapikan tampilan dashboard dan backup'] },
    subjects: ['[UP] rapikan tampilan dashboard dan backup'],
    rewriteFn: async () => 'SKIP'
  });
  assert.equal(skipped.sent, false);
  assert.equal(skipped.reason, 'skipped_internal');
  assert.equal(sent.length, 1);
});
