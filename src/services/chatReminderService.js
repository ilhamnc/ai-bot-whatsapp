// Layanan pembuatan dan pengelolaan pengingat interaktif langsung lewat chat WhatsApp.
import { defaultReminderModel } from '../models/reminderModel.js';
import { getSenderName } from '../models/memoryModel.js';
import { prayerTimezoneLabel } from './promptService.js';

const DRAFT_TTL_MS = 5 * 60 * 1000;
const MAX_REMINDERS_PER_SENDER = 10;

const REMINDER_INTENT_PATTERN = /(?:^|\b)(?:ingetin|ingatkan|ingatin|tolong\s+inget(?:in|kan)|buat(?:kan)?\s+(?:reminder|pengingat)|bikin(?:kan)?\s+(?:reminder|pengingat)|tambah(?:kan)?\s+(?:reminder|pengingat)|set\s+(?:reminder|pengingat)|jadwalkan\s+(?:reminder|pengingat))\b/i;
const REMINDER_QUESTION_GUARD = /^(?:apa\s+(?:itu|kegunaan|fungsi)|gimana\s+cara|bagaimana\s+cara|jelaskan|daftar\s+jadwal)/i;

function getZonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, Number(p.value)]));
  return map;
}

// Konversi tanggal/jam lokal pada zona waktu tertentu ke Date UTC yang presisi.
function zonedDateTimeToUtc({ year, month, day, hour, minute }, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const parts = getZonedParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = targetUtc - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatRunAt(date, timeZone) {
  const label = prayerTimezoneLabel(timeZone);
  const formatted = new Intl.DateTimeFormat('id-ID', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
  return `${formatted} ${label}`;
}

export function isReminderCreationIntent(text) {
  const clean = String(text || '').trim();
  if (!clean || REMINDER_QUESTION_GUARD.test(clean)) return false;
  return REMINDER_INTENT_PATTERN.test(clean);
}

export function parseReminderRequest(text, timeZone = 'Asia/Jakarta', now = new Date()) {
  let working = String(text || '').trim();
  if (!working) return null;

  let runDate = null;
  let hour = null;
  let minute = 0;
  let matchedTime = false;

  // 1. Cek waktu relatif: "10 menit lagi", "2 jam lagi", "1 jam 30 menit lagi"
  const relPattern = /\b(?:(\d{1,2})\s*jam(?:\s+(\d{1,2})\s*menit)?|(\d{1,3})\s*menit)(?:\s+(?:lagi|dari\s+sekarang))?\b/i;
  const relMatch = working.match(relPattern);
  if (relMatch) {
    const hours = Number(relMatch[1] || 0);
    const mins = Number(relMatch[2] || relMatch[3] || 0);
    const totalMs = (hours * 60 + mins) * 60 * 1000;
    if (totalMs >= 60_000 && totalMs <= 7 * 24 * 60 * 60 * 1000) {
      runDate = new Date(now.getTime() + totalMs);
      const local = getZonedParts(runDate, timeZone);
      hour = local.hour;
      minute = local.minute;
      matchedTime = true;
      working = working.replace(relMatch[0], ' ');
    }
  }

  // 2. Cek waktu absolut: "jam 19.00", "pukul 08:30", "jam 7 malam", "14:30"
  if (!matchedTime) {
    let dayOffset = 0;
    if (/\blusa\b/i.test(working)) {
      dayOffset = 2;
      working = working.replace(/\blusa\b/gi, ' ');
    } else if (/\bbesok\b/i.test(working)) {
      dayOffset = 1;
      working = working.replace(/\bbesok\b/gi, ' ');
    } else if (/\bhari\s+ini\b/i.test(working)) {
      working = working.replace(/\bhari\s+ini\b/gi, ' ');
    }

    const absPattern = /\b(?:(?:jam|pukul|pkl\.?)\s*)?([01]?\d|2[0-3])(?:[:.]([0-5]\d))?(?:\s*(pagi|siang|sore|malam|wib|wita|wit))?\b/i;
    const explicitClockPattern = /\b(?:jam|pukul|pkl\.?)\s*([01]?\d|2[0-3])(?:[:.]([0-5]\d))?(?:\s*(pagi|siang|sore|malam|wib|wita|wit))?\b/i;
    const colonClockPattern = /\b([01]?\d|2[0-3])[:.]([0-5]\d)(?:\s*(pagi|siang|sore|malam|wib|wita|wit))?\b/i;
    const absMatch = working.match(explicitClockPattern) || working.match(colonClockPattern)
      || (/\b(pagi|siang|sore|malam)\b/i.test(working) ? working.match(absPattern) : null);

    if (absMatch) {
      hour = Number(absMatch[1]);
      minute = Number(absMatch[2] || 0);
      const period = String(absMatch[3] || '').toLowerCase();
      if (period === 'sore' || period === 'malam') {
        if (hour >= 1 && hour <= 11) hour += 12;
      } else if (period === 'siang') {
        if (hour >= 1 && hour <= 4) hour += 12;
      } else if (period === 'pagi' && hour === 12) {
        hour = 0;
      }
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        const localNow = getZonedParts(now, timeZone);
        const baseDay = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + dayOffset));
        runDate = zonedDateTimeToUtc({
          year: baseDay.getUTCFullYear(),
          month: baseDay.getUTCMonth() + 1,
          day: baseDay.getUTCDate(),
          hour,
          minute
        }, timeZone);
        if (dayOffset === 0 && runDate.getTime() <= now.getTime() + 15_000) {
          const nextDay = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + 1));
          runDate = zonedDateTimeToUtc({
            year: nextDay.getUTCFullYear(),
            month: nextDay.getUTCMonth() + 1,
            day: nextDay.getUTCDate(),
            hour,
            minute
          }, timeZone);
        }
        matchedTime = true;
        working = working.replace(absMatch[0], ' ');
      }
    }
  }

  if (!matchedTime || !runDate) {
    return { missingTime: true };
  }

  // Bersihkan kata perintah di awal untuk mendapatkan isi pesan pengingat
  let reminderText = working
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:tolong\s+|coba\s+|eh\s+|hei\s+|hai\s+)*/i, '')
    .replace(/^(?:ingetin|ingatkan|ingatin|buat(?:kan)?|bikin(?:kan)?|tambah(?:kan)?|set|jadwalkan)\s+/i, '')
    .replace(/^(?:aku|saya|gue|gw|kami|kita|grup(?:\s+ini)?)\s+/i, '')
    .replace(/^(?:reminder|pengingat)\s*/i, '')
    .replace(/\b(?:tiap\s+hari|setiap\s+hari|harian|permanen|rutin|sekali\s+(?:ini\s+)?(?:saja|aja)|kali\s+ini\s+(?:saja|aja)|nanti|pada)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:buat|untuk|tentang|soal|bahwa|kalau|kalo|agar|supaya|:|-)+\s+/i, '')
    .trim();

  if (!reminderText) reminderText = 'Pengingat terjadwal';
  reminderText = reminderText[0].toUpperCase() + reminderText.slice(1);

  return {
    missingTime: false,
    text: reminderText.slice(0, 500),
    hour,
    minute,
    runAt: runDate.toISOString(),
    formattedRunAt: formatRunAt(runDate, timeZone)
  };
}

export function matchConfirmationChoice(body) {
  const clean = String(body || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean.length > 60) return '';

  // 1. Pembatalan (typo & bahasa santai/gaul)
  if (/\b(?:batal\w*|batl|btl|cancel\w*|cncl|ga\s*jadi|gak\s*jadi|gk\s*jadi|g\s*jadi|gajadi|gakjadi|ngga\w*\s*jadi|tidak\s*jadi|tdk\s*jadi|ga\s*usah|gak\s*usah|gk\s*usah|g\s*usah|gausah|gakusah|jangan|jgn|skip|stop|nope)\b/i.test(clean)) {
    return 'cancel';
  }

  // 2. Pilihan 3: Senin–Jumat / hari kerja (dicek sebelum harian agar "permanen senin-jumat" masuk ke sini)
  if (/^(?:(?:no|nomor|pilihan|opsi|yg|yang)\s+)?(?:3|tiga)\b/i.test(clean)
    || /\b(?:senin[\s-]*(?:s\/?d|sampai|sampe|ke)?[\s-]*jumat|sen[\s-]*jum|senjum|hari\s*kerja|hr\s*kerja|weekday\w*)\b/i.test(clean)) {
    return 'weekdays';
  }

  // 3. Pilihan 1: Sekali saja / kali ini aja (typo & bahasa gaul)
  if (/^(?:(?:no|nomor|pilihan|opsi|yg|yang)\s+)?(?:1|satu|1x|1\s*kali|satu\s*kali)\b/i.test(clean)
    || /\b(?:se?k[ae]?l[iy]\w*|skli|skali|kali\s*ini|skrg\s*aj\w*|sekarang\s*aj\w*|hari\s*ini\s*aj\w*|hr\s*ini\s*aj\w*|besok\s*aj\w*|bsk\s*aj\w*|cuma\w*\s*se?kali|cukup\s*se?kali|one\s*time|onetime|once|doang|doank|tok)\b/i.test(clean)) {
    return 'once';
  }

  // 4. Pilihan 2: Permanen / rutin tiap hari (typo & bahasa gaul)
  if (/^(?:(?:no|nomor|pilihan|opsi|yg|yang)\s+)?(?:2|dua)\b/i.test(clean)
    || /\b(?:pe?rm[ae]n\w*|rutin\w*|tiap\s*h[ae]?r\w*|setiap\s*h[ae]?r\w*|stiap\s*h[ae]?r\w*|tphari|harian|daily|terus\w*|selama\w*|selalu|slalu|berulang|tetap|ttp)\b/i.test(clean)) {
    return 'daily';
  }

  return '';
}

export function createChatReminderService(tenant = {}) {
  const pendingDrafts = new Map();

  function getReminderModel() {
    return tenant.reminderModel || defaultReminderModel;
  }

  function syncSchedules() {
    tenant.connectionManager?.syncSchedules?.();
  }

  function getDraftKey(chatId, senderId) {
    return `${chatId}::${senderId}`;
  }

  function cleanupExpiredDrafts() {
    const now = Date.now();
    for (const [key, draft] of pendingDrafts.entries()) {
      if (now > draft.expiresAt) pendingDrafts.delete(key);
    }
  }

  function getSenderKeyForReminder(msg) {
    return String(msg.author || msg.from || '').trim();
  }

  async function handlePendingConfirmation({ msg, body, isReplyToBot = false, isPrivateChat = false }) {
    cleanupExpiredDrafts();
    const senderId = getSenderKeyForReminder(msg);
    const key = getDraftKey(msg.from, senderId);
    const draft = pendingDrafts.get(key);
    if (!draft) return false;

    const choice = matchConfirmationChoice(body);
    if (choice === 'cancel') {
      pendingDrafts.delete(key);
      await msg.reply('Oke, pembuatan pengingat dibatalkan.');
      return true;
    }

    if (!choice) {
      if (isReplyToBot || isPrivateChat) {
        await msg.reply('Pilihannya belum dikenali. Balas *1* (sekali aja), *2* (permanen tiap hari), *3* (Senin–Jumat), atau *batal*.');
        return true;
      }
      return false;
    }

    const mode = choice;

    pendingDrafts.delete(key);
    const reminderModel = getReminderModel();
    const existingMine = reminderModel.getReminders().filter(r => r.createdBy === senderId);
    if (existingMine.length >= MAX_REMINDERS_PER_SENDER) {
      await msg.reply(`Batas maksimal ${MAX_REMINDERS_PER_SENDER} pengingat aktif per orang sudah tercapai. Hapus dulu dengan !reminderku lalu !hapusreminder <nomor>.`);
      return true;
    }

    const namePrefix = draft.isPrivateChat ? `Pribadi (${draft.senderLabel})` : `Grup (${draft.senderLabel})`;
    const shortTopic = draft.text.slice(0, 36);
    const name = `${namePrefix}: ${shortTopic}`.slice(0, 80);
    const targetChatId = draft.isPrivateChat ? msg.from : '';
    const targetLabel = draft.isPrivateChat ? `Pribadi (${draft.senderLabel})` : 'Grup Target';
    const tz = reminderModel.getPrayerReminderSettings().timezone;
    const tzLabel = prayerTimezoneLabel(tz);

    try {
      if (mode === 'once') {
        reminderModel.createReminder({
          name,
          oneTime: true,
          runAt: draft.runAt,
          targetChatId,
          targetLabel,
          createdBy: senderId,
          text: draft.text,
          enabled: true
        });
        syncSchedules();
        await msg.reply(
          `✅ Pengingat *sekali saja* tersimpan!\n`
          + `• Pesan: *${draft.text}*\n`
          + `• Waktu: *${draft.formattedRunAt}*\n`
          + `• Tujuan: *${draft.isPrivateChat ? 'Chat pribadimu' : 'Grup ini'}*\n`
          + `_Otomatis terhapus setelah terkirim. Ketik !reminderku untuk melihat daftar pengingatmu._`
        );
      } else {
        const cronExpr = mode === 'weekdays'
          ? `${draft.minute} ${draft.hour} * * 1-5`
          : `${draft.minute} ${draft.hour} * * *`;
        const scheduleLabel = mode === 'weekdays'
          ? `Senin–Jumat pukul ${pad2(draft.hour)}:${pad2(draft.minute)} ${tzLabel}`
          : `Setiap hari pukul ${pad2(draft.hour)}:${pad2(draft.minute)} ${tzLabel}`;
        reminderModel.createReminder({
          name,
          oneTime: false,
          cronExpressions: [cronExpr],
          targetChatId,
          targetLabel,
          createdBy: senderId,
          text: draft.text,
          enabled: true
        });
        syncSchedules();
        await msg.reply(
          `✅ Pengingat *permanen (rutin)* tersimpan!\n`
          + `• Pesan: *${draft.text}*\n`
          + `• Jadwal: *${scheduleLabel}*\n`
          + `• Tujuan: *${draft.isPrivateChat ? 'Chat pribadimu' : 'Grup ini'}*\n`
          + `_Ketik !reminderku untuk melihat atau menghapus pengingatmu._`
        );
      }
    } catch (error) {
      await msg.reply(`⚠️ Gagal menyimpan pengingat: ${error.message}`);
    }
    return true;
  }

  async function tryCreateReminderFromChat({ msg, question, isPrivateChat }) {
    if (!isReminderCreationIntent(question)) return false;

    const reminderModel = getReminderModel();
    const tz = reminderModel.getPrayerReminderSettings().timezone;
    const parsed = parseReminderRequest(question, tz);
    if (!parsed || parsed.missingTime) {
      await msg.reply(
        'Boleh! Sebutkan juga jam atau waktunya ya.\n'
        + 'Contoh: `ingetin jam 19.00 kumpul tugas` atau `ingetin 30 menit lagi matikan kompor`.'
      );
      return true;
    }

    const senderId = getSenderKeyForReminder(msg);
    const senderLabel = getSenderName(msg);
    const key = getDraftKey(msg.from, senderId);
    pendingDrafts.set(key, {
      ...parsed,
      isPrivateChat,
      senderId,
      senderLabel,
      expiresAt: Date.now() + DRAFT_TTL_MS
    });

    await msg.reply(
      `⏰ *Konfirmasi Pengingat*\n`
      + `• Pesan: *${parsed.text}*\n`
      + `• Waktu: *${parsed.formattedRunAt}*\n`
      + `• Tujuan: *${isPrivateChat ? 'Chat pribadimu' : 'Grup ini'}*\n\n`
      + `Mau dijadikan pengingat *sekali ini saja* atau *permanen (rutin)*?\n`
      + `Balas:\n`
      + `• *1* — Sekali ini saja (otomatis dihapus setelah terkirim)\n`
      + `• *2* — Permanen setiap hari (${pad2(parsed.hour)}:${pad2(parsed.minute)})\n`
      + `• *3* — Permanen Senin–Jumat (${pad2(parsed.hour)}:${pad2(parsed.minute)})\n`
      + `• *batal* — Batalkan`
    );
    return true;
  }

  async function handleReminderCommand({ msg, body, isPrivateChat }) {
    const lower = String(body || '').trim().toLowerCase();
    const senderId = getSenderKeyForReminder(msg);
    const reminderModel = getReminderModel();
    const tz = reminderModel.getPrayerReminderSettings().timezone;

    const myReminders = reminderModel.getReminders().filter(r =>
      r.createdBy === senderId || (isPrivateChat && r.targetChatId === msg.from)
    );

    if (lower === '!reminderku') {
      if (!myReminders.length) {
        await msg.reply('Kamu belum punya pengingat aktif. Coba kirim: `ingetin jam 19.00 kumpul laporan`.');
        return true;
      }
      const lines = myReminders.map((r, idx) => {
        const when = r.oneTime && r.runAt
          ? `Sekali: ${formatRunAt(new Date(r.runAt), tz)}`
          : `Rutin: \`${(r.cronExpressions || [r.cron]).join(' | ')}\``;
        const target = r.targetChatId ? 'Pribadi' : 'Grup';
        return `${idx + 1}. *${r.text.slice(0, 60)}*\n   (${when} · ${target})`;
      });
      await msg.reply(
        `⏰ *Pengingat Aktif Kamu (${myReminders.length})*\n\n${lines.join('\n')}\n\n`
        + `_Untuk menghapus, ketik: !hapusreminder <nomor>_`
      );
      return true;
    }

    const delMatch = lower.match(/^!hapusreminder\s+(\d+)$/);
    if (delMatch) {
      const index = Number(delMatch[1]) - 1;
      const target = myReminders[index];
      if (!target) {
        await msg.reply('Nomor pengingat tidak ditemukan. Cek daftarnya dulu dengan `!reminderku`.');
        return true;
      }
      reminderModel.deleteReminder(target.id);
      syncSchedules();
      await msg.reply(`🗑️ Pengingat *"${target.text.slice(0, 60)}"* berhasil dihapus.`);
      return true;
    }

    return false;
  }

  return {
    handlePendingConfirmation,
    tryCreateReminderFromChat,
    handleReminderCommand
  };
}
