// Controller khusus untuk menangani perintah teks berawalan tanda seru (!) per pengguna.
import { defaultReminderModel, sendReminderWithAllTag } from '../models/reminderModel.js';
import { defaultMemoryModel, MAX_MEMORY_PAIRS, MAX_MEMORY_CHARACTERS } from '../models/memoryModel.js';
import { defaultChatHistoryModel } from '../models/chatHistoryModel.js';
import { defaultBotSettingsModel } from '../models/botSettingsModel.js';
import { defaultAiConfigModel } from '../models/aiConfigModel.js';
import { defaultAiService, formatTimeWib } from '../services/aiService.js';
import { defaultMentionStore, normalizeMentionId } from '../services/mentionService.js';

export const HELP_MESSAGE = [
  '🤖 *AiBot WhatsApp*',
  '',
  '!ai pertanyaan / @AiBot pertanyaan — Tanya AI di grup',
  'Panggilan santai: aibot, ibot, atau bot (contoh: "ibot, ini apa?" / "enak ga bot?" / "botnya kok diam?")',
  'Kalau cuma dipanggil tanpa pertanyaan, AiBot akan menyahut singkat.',
  'Balas pesan AiBot — Lanjutkan obrolan tanpa mention',
  '!schedule — Lihat jadwal reminder',
  '!reminderku — Lihat pengingat yang kamu buat lewat chat',
  '!hapusreminder <nomor> — Hapus pengingat milikmu',
  'Buat reminder lewat chat: "ingetin jam 19.00 kumpul tugas" (pilih sekali saja atau permanen)',
  '!status — Status bot',
  '!model — Status model AI',
  '!memori — Memori obrolan grup',
  '!help — Bantuan ini',
  '!idgrup — Pilih grup ini sebagai target (jika belum dikunci)',
  '!myid — Tampilkan ID pengirim di terminal',
  '!daftarbot @AiBot — Aktifkan mention (admin)',
  '!reminder on / off — Aktif/nonaktif pengingat (admin)',
  '!testreminder / !testkirim — Kirim pengingat uji (admin)',
  '!resetai — Reset memori grup (admin)',
  '',
  'Pengaturan reminder, API key, dan jadwal shalat tersedia di dashboard.',
  'Admin: !hapusriwayat menghapus arsip chat grup.'
].join('\n');

export function checkIsAdmin(adminCandidates = [], customAdminIds = null) {
  const sourceList = Array.isArray(customAdminIds)
    ? customAdminIds
    : (process.env.BOT_ADMIN_IDS || '').split(',').map(value => value.trim()).filter(Boolean);
  const allowedAdminIds = new Set(sourceList);
  return adminCandidates.filter(Boolean).some(id => allowedAdminIds.has(id)
    || (/^\d+@(c\.us|s\.whatsapp\.net)$/.test(id)
      && [...allowedAdminIds].some(allowed => /^\d+@(c\.us|s\.whatsapp\.net)$/.test(allowed)
        && allowed.split('@')[0] === id.split('@')[0])));
}

export async function handleBotCommand({ msg, body, client, getIsReady, tenant = {} }) {
  const botSettingsModel = tenant.botSettingsModel || defaultBotSettingsModel;
  const reminderModel = tenant.reminderModel || defaultReminderModel;
  const memoryModel = tenant.memoryModel || defaultMemoryModel;
  const chatHistoryModel = tenant.chatHistoryModel || defaultChatHistoryModel;
  const aiConfigModel = tenant.aiConfigModel || defaultAiConfigModel;
  const aiService = tenant.aiService || defaultAiService;
  const mentionStore = tenant.mentionStore || defaultMentionStore;

  const lower = body.toLowerCase().trim();

  if (lower === '!help') {
    await msg.reply(HELP_MESSAGE);
    return true;
  }

  if (lower === '!idgrup') {
    if (!msg.from?.endsWith('@g.us')) {
      await msg.reply('Perintah !idgrup hanya dapat digunakan di dalam grup WhatsApp.');
      return true;
    }
    let groupName = msg.from;
    try {
      const chat = await msg.getChat();
      groupName = chat?.name && chat.name !== msg.from ? chat.name : chat?.groupMetadata?.subject || msg.from;
    } catch { /* Nama grup boleh belum tersedia */ }
    if (groupName === msg.from) {
      try {
        const chat = await client.getChatById(msg.from);
        groupName = chat?.name && chat.name !== msg.from ? chat.name : chat?.groupMetadata?.subject || msg.from;
      } catch { /* Nama dapat dilengkapi saat dashboard dibuka */ }
    }
    const group = botSettingsModel.registerGroupFromCommand(msg.from, groupName);
    console.log(`[${tenant.userId || 'admin'}] Grup terdaftar: ${groupName} (${msg.from}); target: ${group.targetId || 'belum dipilih'}.`);
    await msg.reply(group.locked
      ? `ID grup ini dicatat: ${msg.from}. Grup target tetap terkunci pada ${group.targetId}.`
      : `Sip, grup ini sekarang jadi target AiBot: ${msg.from}.`);
    return true;
  }

  const targetGroup = botSettingsModel.getTargetGroup();
  if (!targetGroup || msg.from !== targetGroup) return false;

  const senderId = (msg.author || '').trim();
  const senderAlt = (msg.authorAlt || '').trim();
  const admin = checkIsAdmin([senderId, senderAlt], aiConfigModel.getBotAdminIds());

  if (/^!daftarbot(?:\s|$)/i.test(body)) {
    if (!admin) {
      await msg.reply('Cuma admin yang bisa daftarin mention bot. Cek pengaturan ID Admin WA di dashboard.');
      return true;
    }
    const ids = (Array.isArray(msg.mentionedIds) ? msg.mentionedIds : [])
      .map(normalizeMentionId).filter(Boolean);
    if (ids.length !== 1 || !/^\d+@(lid|c\.us)$/.test(ids[0])) {
      await msg.reply('Ketik !daftarbot lalu pilih @AiBot dari daftar anggota. Harus tepat satu mention.');
      return true;
    }
    mentionStore.saveBotMentionId(ids[0]);
    console.log(`[${tenant.userId || 'admin'}] [MENTION] ID bot berhasil didaftarkan oleh admin.`);
    await msg.reply('✅ Sip, mention AiBot udah aktif! Coba @AiBot halo.');
    return true;
  }

  if (lower === '!myid') {
    console.log(`[${tenant.userId || 'admin'}] ID PENGIRIM: ` + (senderId || '(tidak terdeteksi)'));
    if (senderAlt) console.log(`[${tenant.userId || 'admin'}] ID alternatif: ` + senderAlt);
    await msg.reply(senderId
      ? `ID pengirim: ${senderId}\nTambahkan ID ini ke pengaturan Admin Grup WA di dashboard.`
      : 'ID pengirim belum terdeteksi. Periksa terminal.');
    return true;
  }

  if (lower === '!schedule') {
    const reminders = reminderModel.getReminders();
    const schedule = reminders.length
      ? reminders.map(reminder => `- ${reminder.enabled ? '✅' : '⏸️'} *${reminder.name}*: \`${(reminder.cronExpressions || [reminder.cron]).join(' | ')}\``).join('\n')
      : 'Belum ada reminder yang dibuat.';
    await msg.reply(`⏰ *Jadwal reminder* (${reminderModel.getPrayerReminderSettings().timezone})\nStatus global: *${reminderModel.state.enabled ? 'Aktif' : 'Nonaktif'}*\n\n${schedule}`);
    return true;
  }

  if (lower === '!model') {
    await msg.reply(`🤖 *Status model AI*\n\n${aiService.getModelStatus()}\n\nMaks. ${aiService.getMaxModelsPerRequest()} model per pesan. Bot memprioritaskan model pertama lagi setelah masa jeda selesai.`);
    return true;
  }

  if (lower === '!status') {
    const memoryInfo = memoryModel.getGroupMemoryInfo(msg.from);
    const successfulModels = aiService.getLastSuccessfulModel();
    const lastChatModel = successfulModels.chat;
    const lastSummaryModel = successfulModels.ringkasan;
    const nextCandidate = aiService.getNextModelCandidate();
    await msg.reply(
      `✅ *Status AiBot*\n` +
      `- WhatsApp: ${getIsReady() ? 'terhubung' : 'belum siap'}\n` +
      `- Provider: ${aiService.getProviderDisplayName()}\n` +
      `- Model utama: ${aiService.getPrimaryModelName()}\n` +
      `- Terakhir menjawab: ${lastChatModel ? `${lastChatModel.provider ? lastChatModel.provider + ':' : ''}${lastChatModel.model}` : 'belum ada sejak bot dinyalakan'}\n` +
      (lastChatModel ? `- Waktu answer: ${formatTimeWib(lastChatModel.at)}\n` : '') +
      `- Kandidat question berikutnya: ${nextCandidate || 'semua model sedang jeda/limit atau API key belum diisi'}\n` +
      `- Ringkasan terakhir: ${lastSummaryModel ? `${lastSummaryModel.provider ? lastSummaryModel.provider + ':' : ''}${lastSummaryModel.model}` : 'belum ada sejak bot dinyalakan'}\n` +
      `- Reminder: ${reminderModel.state.enabled ? 'aktif' : 'nonaktif'} (${reminderModel.getReminders().filter(r => r.enabled).length}/${reminderModel.getReminders().length} schedule aktif)\n` +
      ` - Memori bersama: ${memoryInfo.pairCount}/${MAX_MEMORY_PAIRS} pasang;\n` +
      ` - Ringkasan: ${memoryInfo.hasSummary ? 'ada' : 'belum'}; \n` +
      ` - Antre: ${memoryInfo.pendingPairCount} pasang.\n\n` +
      ` - _Status diperbarui saat perintah dikirim. Kandidat bergantung pada ketersediaan layanan AI._`
    );
    return true;
  }

  if (lower === '!memori') {
    const memoryInfo = memoryModel.getGroupMemoryInfo(msg.from);
    const archiveInfo = chatHistoryModel.getChatHistoryStats(msg.from);
    await msg.reply(
      `🧠 *Memori bersama grup (dengan identitas anggota)*\n` +
      `Percakapan terbaru: *${memoryInfo.pairCount}/${MAX_MEMORY_PAIRS} pasang* (${memoryInfo.characterCount}/${MAX_MEMORY_CHARACTERS} karakter)\n` +
      `Ringkasan otomatis: *${memoryInfo.hasSummary ? 'aktif / tersedia' : 'aktif / belum terbentuk'}* (${memoryInfo.summaryCharacterCount} karakter)\n` +
      `Menunggu diringkas: *${memoryInfo.pendingPairCount} pasang*\n` +
      `Kedaluwarsa setelah *${memoryInfo.expirationDays} hari* tanpa interaksi.\n` +
      `Arsip chat lokal: *${archiveInfo.messageCount} pesan teks/caption*.\n` +
      `Pertanyaan yang merujuk obrolan grup memakai konteks arsip yang relevan.`
    );
    return true;
  }

  if (lower === '!resetai') {
    if (!admin) {
      await msg.reply('Perintah ini cuma buat admin bot ya bro.');
      return true;
    }
    memoryModel.resetGroupMemory(msg.from);
    await msg.reply('🧠 Sip, memori obrolan grup udah dikosongkan. Mulai sekarang konteksnya fresh lagi.');
    return true;
  }

  if (lower === '!hapusriwayat') {
    if (!admin) {
      await msg.reply('Hanya admin terdaftar yang boleh menghapus arsip chat.');
      return true;
    }
    const deletedCount = chatHistoryModel.clearGroupChatHistory(msg.from);
    await msg.reply(`Arsip chat grup sudah dihapus (${deletedCount} pesan). Pesan baru akan tersimpan lagi.`);
    return true;
  }

  if (lower === '!reminder on' || lower === '!reminder off') {
    if (!admin) {
      await msg.reply('Perintah ini hanya untuk admin grup.');
      return true;
    }
    reminderModel.state.enabled = lower.endsWith('on');
    reminderModel.saveState();
    await msg.reply(`Pengingat sekarang *${reminderModel.state.enabled ? 'AKTIF' : 'NONAKTIF'}*.`);
    return true;
  }

  if (lower === '!testkirim' || lower === '!testreminder') {
    if (!admin) {
      await msg.reply('Hanya admin terdaftar yang boleh menguji pengiriman.');
      return true;
    }
    try {
      const testReminderText = await reminderModel.createReminderVariant(reminderModel.reminderText(), 'Uji kirim reminder');
      await sendReminderWithAllTag(client, targetGroup, '🧪 *UJI KIRIM OTOMATIS*\n\n' + testReminderText);
      console.log(`[${tenant.userId || 'admin'}] Perintah pengiriman langsung ke grup sudah dijalankan.`);
    } catch (error) {
      console.error('Uji kirim otomatis gagal. Jenis error:', error?.name || 'Error');
      await msg.reply('⚠️ Pengiriman langsung gagal. Lihat error di CMD.');
    }
    return true;
  }

  return false;
}
