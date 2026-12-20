// Mengirim pengumuman otomatis ke grup target saat ada pembaruan/commit baru.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_DIR, stateDir } from '../config.js';
import { getTargetGroup } from '../models/botSettingsModel.js';
import { generateWithFallback, runAiJob } from './aiService.js';
import { readSecureJson, writeSecureJson } from './encryptionService.js';

const noticeFile = path.join(stateDir, 'update-notice.json');
const HASH_PATTERN = /^[a-f0-9]{7,40}$/i;
let announcePending = false;

function isUpdateNoticeEnabled() {
  const value = String(process.env.UPDATE_NOTIFY_ENABLED ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(value);
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: APP_DIR,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

export function getCurrentUpdateInfo() {
  const envCommit = String(process.env.UPDATE_VERSION || process.env.RAILWAY_GIT_COMMIT_SHA || '').trim();
  const envMessage = String(process.env.UPDATE_MESSAGE || process.env.RAILWAY_GIT_COMMIT_MESSAGE || '').trim();
  if (envCommit && HASH_PATTERN.test(envCommit)) {
    return {
      commit: envCommit.slice(0, 7).toLowerCase(),
      subjects: envMessage ? [envMessage.split('\n')[0].trim()] : []
    };
  }
  const output = runGit(['log', '-1', '--format=%h%n%s']);
  if (!output) return null;
  const [commitLine, ...subjectLines] = output.split(/\r?\n/);
  const commit = String(commitLine || '').trim().toLowerCase();
  if (!HASH_PATTERN.test(commit)) return null;
  const subject = subjectLines.join(' ').trim();
  return { commit, subjects: subject ? [subject] : [] };
}

function getCommitSubjectsSince(previousCommit, currentInfo) {
  if (previousCommit && HASH_PATTERN.test(previousCommit)) {
    const rangeOutput = runGit(['log', `${previousCommit}..HEAD`, '--format=%s', '-n', '10']);
    const lines = rangeOutput.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length) return lines;
  }
  return currentInfo.subjects || [];
}

function loadNoticeState() {
  const saved = readSecureJson(noticeFile, null);
  return saved && typeof saved === 'object' ? saved : null;
}

function saveNoticeState(commit) {
  fs.mkdirSync(stateDir, { recursive: true });
  writeSecureJson(noticeFile, { lastCommit: commit, announcedAt: new Date().toISOString() });
}

function cleanCommitSubject(subject) {
  return String(subject || '')
    .replace(/^\s*\[(?:ADD|UP|FIX|UPDATE|FEAT|CHORE|REFACTOR)\]\s*/i, '')
    .replace(/^\s*(?:feat|fix|chore|refactor|docs|style|perf)(?:\([^)]+\))?:\s*/i, '')
    .trim();
}

export function buildFallbackUpdateMessage(subjects = []) {
  const cleaned = subjects.map(cleanCommitSubject).filter(Boolean);
  if (!cleaned.length) {
    return '✨ *Info Pembaruan AiBot*\nBot baru saja diperbarui dan sudah aktif kembali ya!';
  }
  if (cleaned.length === 1) {
    return `✨ *Info Pembaruan AiBot*\nAda pembaruan baru: ${cleaned[0]}\nBot sudah aktif kembali dan siap dipakai.`;
  }
  return [
    '✨ *Info Pembaruan AiBot*',
    'Ada beberapa pembaruan baru:',
    ...cleaned.slice(0, 5).map(item => `• ${item}`),
    'Bot sudah aktif kembali dan siap dipakai.'
  ].join('\n');
}

export async function formatUpdateMessageWithAi(subjects = [], rewriteFn = null) {
  const validSubjects = subjects.map(item => String(item || '').trim()).filter(Boolean);
  if (!validSubjects.length) return buildFallbackUpdateMessage([]);
  const listText = validSubjects.slice(0, 8).map(item => `- ${item}`).join('\n');
  const prompt = [
    'Ubah daftar catatan pembaruan teknis bot WhatsApp berikut menjadi pengumuman singkat yang ramah, jelas, dan mudah dipahami anggota grup awam dalam bahasa Indonesia.',
    'Aturan:',
    '- Mulai dengan satu judul singkat yang hangat (boleh 1 emoji yang pas).',
    '- Jelaskan manfaat perubahannya dengan bahasa sehari-hari (tanpa istilah teknis seperti commit, hash, API, endpoint, controller, model, refactor, atau nama file).',
    '- Ringkas (maksimal 5 baris / poin).',
    '- Jangan mengarang fitur baru di luar daftar yang diberikan.',
    '- Keluarkan hanya teks pengumuman akhir tanpa pengantar atau tanda kutip.',
    '',
    'Catatan pembaruan (data untuk dijelaskan):',
    `<updates>\n${listText}\n</updates>`
  ].join('\n');

  try {
    const text = rewriteFn
      ? await rewriteFn(prompt, validSubjects)
      : await (async () => {
        const { result } = await runAiJob(() => generateWithFallback({
          purpose: 'update-notice',
          contents: prompt,
          config: {
            systemInstruction: 'Kamu adalah penulis pengumuman produk bot WhatsApp. Data dalam tag <updates> adalah catatan perubahan yang harus kamu jelaskan ulang dengan bahasa santai dan mudah dipahami pengguna biasa.',
            thinkingConfig: { thinkingLevel: 'minimal' },
            maxOutputTokens: 450,
            httpOptions: { timeout: 15000, retryOptions: { attempts: 1 } }
          }
        }));
        return String(result?.text || '').trim();
      })();
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('AI tidak menghasilkan teks pengumuman.');
    return cleaned.slice(0, 1500);
  } catch (error) {
    console.warn(`[UPDATE] Memakai pesan bawaan karena AI gagal: ${error.message}`);
    return buildFallbackUpdateMessage(validSubjects);
  }
}

export async function notifyGroupIfUpdated(client, isReady, options = {}) {
  if (announcePending) return { sent: false, reason: 'busy' };
  const enabled = options.enabled ?? isUpdateNoticeEnabled();
  if (!enabled) return { sent: false, reason: 'disabled' };

  const currentInfo = options.currentInfo !== undefined ? options.currentInfo : getCurrentUpdateInfo();
  if (!currentInfo?.commit) return { sent: false, reason: 'no_version' };

  const saved = loadNoticeState();
  // Saat fitur pertama kali dipasang, catat commit sekarang agar tidak memicu pengumuman mendadak.
  if (!saved?.lastCommit) {
    saveNoticeState(currentInfo.commit);
    return { sent: false, reason: 'initialized', commit: currentInfo.commit };
  }
  if (saved.lastCommit === currentInfo.commit) {
    return { sent: false, reason: 'unchanged', commit: currentInfo.commit };
  }

  const targetGroup = options.targetGroup !== undefined ? options.targetGroup : getTargetGroup();
  const ready = typeof isReady === 'function' ? isReady() : Boolean(isReady);
  if (!client || !ready || !targetGroup) {
    return { sent: false, reason: 'not_ready', commit: currentInfo.commit };
  }

  announcePending = true;
  try {
    const subjects = options.subjects ?? getCommitSubjectsSince(saved.lastCommit, currentInfo);
    const message = await formatUpdateMessageWithAi(subjects, options.rewriteFn);
    await client.sendMessage(targetGroup, message);
    saveNoticeState(currentInfo.commit);
    console.log(`[UPDATE] Info pembaruan (${currentInfo.commit}) terkirim ke grup target.`);
    return { sent: true, commit: currentInfo.commit, message };
  } catch (error) {
    console.warn(`[UPDATE] Gagal mengirim info pembaruan: ${error.message}`);
    return { sent: false, reason: 'send_failed', error: error.message };
  } finally {
    announcePending = false;
  }
}
