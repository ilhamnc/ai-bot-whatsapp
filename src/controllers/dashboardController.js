// Controller dashboard: menyajikan halaman lokal dan API per pengguna (multi-tenant + RBAC).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authDir as rootAuthDir, stateDir as rootStateDir } from '../config.js';
import { defaultBotSettingsModel } from '../models/botSettingsModel.js';
import { defaultReminderModel } from '../models/reminderModel.js';
import { defaultChatHistoryModel } from '../models/chatHistoryModel.js';
import { defaultAiStyleModel } from '../models/aiStyleModel.js';
import { defaultAiConfigModel } from '../models/aiConfigModel.js';
import { defaultAiService } from '../services/aiService.js';
import { getBackupStatus, getDirectorySizeBytes, runAutoBackup } from '../services/autoBackupService.js';
import { clearLogs, getLogs } from '../services/logBufferService.js';
import { previewPrayerTimes } from '../services/prayerReminderService.js';
import {
  approveUser, countPendingUsers, deleteUser, listUsers, rejectUser, setUserDisabled
} from '../models/userModel.js';

const viewPath = fileURLToPath(new URL('../views/reminders.html', import.meta.url));
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_IMPORT_BYTES = 512 * 1024;
const BACKUP_FORMAT = 'aibot-whatsapp-backup';
const BACKUP_VERSION = 1;

function respond(response, status, body, contentType = 'application/json; charset=utf-8', extraHeaders = {}) {
  response.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store', ...extraHeaders });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readJson(request, maxBytes = MAX_REQUEST_BYTES) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw) > maxBytes) throw new Error('Ukuran data terlalu besar.');
  }
  try { return JSON.parse(raw || '{}'); } catch { throw new Error('Format JSON tidak valid.'); }
}

function buildBackupPayload(reminderModel, aiStyleModel, botSettingsModel) {
  const aiStyle = aiStyleModel.getAiStyleSettings();
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    globallyEnabled: reminderModel.state.enabled === true,
    reminders: reminderModel.getReminders().map(({ name, cron, cronExpressions, text, enabled }) => ({
      name,
      cron,
      cronExpressions,
      text,
      enabled
    })),
    prayerReminder: reminderModel.getPrayerReminderSettings(),
    aiStyle: {
      styleInstruction: aiStyle.isCustom ? aiStyle.styleInstruction : ''
    },
    groupSettings: botSettingsModel.getGroupSettings()
  };
}

async function readGroupName(connectionManager, groupId) {
  if (!connectionManager?.isReady()) return '';
  try {
    const chat = await connectionManager.getClient().getChatById(groupId);
    return chat?.name && chat.name !== groupId ? chat.name : chat?.groupMetadata?.subject || '';
  } catch { return ''; }
}

export async function handleDashboardRequest(
  request,
  response,
  syncSchedules,
  getConnectionInfo,
  connectionManager,
  context = {}
) {
  const user = context.user || { id: 'admin', username: 'admin', displayName: 'Administrator', role: 'admin', status: 'approved' };
  const isAdmin = user.role === 'admin';
  const tenant = context.tenant || {};
  const tenantManager = context.tenantManager || null;

  const botSettingsModel = tenant.botSettingsModel || defaultBotSettingsModel;
  const reminderModel = tenant.reminderModel || defaultReminderModel;
  const chatHistoryModel = tenant.chatHistoryModel || defaultChatHistoryModel;
  const aiStyleModel = tenant.aiStyleModel || defaultAiStyleModel;
  const aiConfigModel = tenant.aiConfigModel || defaultAiConfigModel;
  const aiService = tenant.aiService || defaultAiService;

  const url = new URL(request.url, 'http://127.0.0.1');

  if (request.method === 'GET' && url.pathname === '/') {
    return respond(response, 200, fs.readFileSync(viewPath, 'utf8'), 'text/html; charset=utf-8');
  }

  if (request.method === 'GET' && url.pathname === '/api/me') {
    return respond(response, 200, {
      user,
      pendingUsersCount: isAdmin ? countPendingUsers() : 0
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/ai-config') {
    return respond(response, 200, {
      ...aiConfigModel.getPublicSettings(),
      providerDisplayName: aiService.getProviderDisplayName(),
      modelStatus: aiService.getModelStatus()
    });
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/ai-config') {
    try {
      const updated = aiConfigModel.updateSettings(await readJson(request));
      aiService.resetCooldowns();
      return respond(response, 200, {
        ...updated,
        providerDisplayName: aiService.getProviderDisplayName(),
        modelStatus: aiService.getModelStatus()
      });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }

  // ===== Endpoint Khusus Admin (Manajemen User & Monitoring VPS) =====
  if (url.pathname.startsWith('/api/admin/')) {
    if (!isAdmin) return respond(response, 403, { error: 'Akses khusus admin.' });

    if (request.method === 'GET' && url.pathname === '/api/admin/logs') {
      const level = url.searchParams.get('level') || 'all';
      const limit = url.searchParams.get('limit') || '150';
      const search = url.searchParams.get('q') || '';
      return respond(response, 200, getLogs({ level, limit, search }));
    }

    if (request.method === 'POST' && url.pathname === '/api/admin/logs/clear') {
      clearLogs();
      return respond(response, 200, { cleared: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/admin/users') {
      const users = listUsers().map(item => ({
        ...item,
        bot: tenantManager ? tenantManager.getTenantSummary(item.id) : null
      }));
      return respond(response, 200, { users, pendingCount: countPendingUsers() });
    }

    const actionMatch = url.pathname.match(/^\/api\/admin\/users\/([a-z0-9_-]+)\/(approve|reject|toggle-disable)$/i);
    if (actionMatch && request.method === 'POST') {
      const [, targetId, action] = actionMatch;
      try {
        if (action === 'approve') {
          const updated = approveUser(targetId, user.id);
          return respond(response, 200, { user: updated });
        }
        if (action === 'reject') {
          const updated = rejectUser(targetId, user.id);
          if (tenantManager) await tenantManager.stopTenant(targetId);
          return respond(response, 200, { user: updated });
        }
        if (action === 'toggle-disable') {
          const body = await readJson(request);
          const updated = setUserDisabled(targetId, Boolean(body.disabled));
          if (updated.status === 'disabled' && tenantManager) {
            await tenantManager.stopTenant(targetId);
          }
          return respond(response, 200, { user: updated });
        }
      } catch (error) {
        return respond(response, 400, { error: error.message });
      }
    }

    const deleteMatch = url.pathname.match(/^\/api\/admin\/users\/([a-z0-9_-]+)$/i);
    if (deleteMatch && request.method === 'DELETE') {
      try {
        const targetId = deleteMatch[1];
        const removed = deleteUser(targetId);
        if (tenantManager) await tenantManager.deleteTenantData(targetId);
        return respond(response, 200, { deleted: true, user: removed });
      } catch (error) {
        return respond(response, 400, { error: error.message });
      }
    }

    return respond(response, 404, { error: 'Endpoint admin tidak ditemukan.' });
  }

  if (request.method === 'POST' && url.pathname === '/api/backup/snapshot') {
    if (!isAdmin) return respond(response, 403, { error: 'Akses khusus admin.' });
    try {
      const snapshot = runAutoBackup();
      return respond(response, 200, { success: true, snapshot, status: getBackupStatus() });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/system/status') {
    if (!isAdmin) return respond(response, 403, { error: 'Akses khusus admin.' });
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
    let disk = null;
    try {
      const stats = fs.statfsSync(rootStateDir);
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      disk = {
        totalBytes,
        usedBytes,
        freeBytes,
        usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0
      };
    } catch {
      disk = null;
    }
    const dbFile = path.join(rootStateDir, 'chat-history.sqlite');
    let chatDbBytes = 0;
    for (const candidate of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
      try { chatDbBytes += fs.statSync(candidate).size; } catch { /* file belum ada */ }
    }
    const targetGroup = botSettingsModel.getTargetGroup();
    const archive = targetGroup
      ? chatHistoryModel.getChatHistoryStats(targetGroup)
      : { messageCount: 0, firstMessageAt: null, lastMessageAt: null, summaryUpdatedAt: null, retentionDays: chatHistoryModel.getChatHistoryRetentionDays() };
    const allUsers = listUsers();
    return respond(response, 200, {
      timestamp: new Date().toISOString(),
      hostname: os.hostname(),
      uptimeSeconds: Math.floor(os.uptime()),
      processUptimeSeconds: Math.floor(process.uptime()),
      loadAverage: Math.round((os.loadavg()[0] || 0) * 100) / 100,
      memory: {
        totalBytes: totalMemBytes,
        usedBytes: usedMemBytes,
        freeBytes: freeMemBytes,
        usedPercent: totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 1000) / 10 : 0,
        processRssBytes: process.memoryUsage().rss
      },
      disk,
      storage: {
        stateBytes: getDirectorySizeBytes(rootStateDir, { excludeNames: ['backups'] }),
        authBytes: getDirectorySizeBytes(rootAuthDir),
        chatDbBytes
      },
      archive,
      backup: getBackupStatus(),
      users: {
        total: allUsers.length,
        approved: allUsers.filter(u => u.status === 'approved').length,
        pending: allUsers.filter(u => u.status === 'pending').length,
        activeBots: tenantManager ? tenantManager.listActiveTenantIds().length : 1
      },
      knowledgeDir: path.join(rootStateDir, 'knowledge')
    });
  }

  // ===== Endpoint Per-User (Milik User yang Sedang Login) =====
  if (request.method === 'GET' && url.pathname === '/api/reminders') {
    return respond(response, 200, {
      timezone: reminderModel.getPrayerReminderSettings().timezone,
      globallyEnabled: reminderModel.state.enabled,
      reminders: reminderModel.getReminders()
    });
  }
  if (request.method === 'GET' && url.pathname === '/api/prayer-reminder') {
    return respond(response, 200, { settings: reminderModel.getPrayerReminderSettings() });
  }
  if (request.method === 'GET' && url.pathname === '/api/prayer-reminder/preview') {
    try {
      const settings = {
        ...reminderModel.getPrayerReminderSettings(),
        city: url.searchParams.get('city') || '',
        country: url.searchParams.get('country') || '',
        timezone: url.searchParams.get('timezone') || ''
      };
      const preview = await previewPrayerTimes(settings);
      if (!preview) return respond(response, 502, { error: 'Jadwal belum bisa diambil. Cek ejaan kota dan koneksi internet.' });
      return respond(response, 200, preview);
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (request.method === 'PUT' && url.pathname === '/api/prayer-reminder') {
    try {
      const settings = reminderModel.savePrayerReminderSettings(await readJson(request));
      syncSchedules();
      return respond(response, 200, { settings });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/connection') {
    const connectionInfo = getConnectionInfo?.() || { status: 'idle', qrDataUrl: null };
    return respond(response, 200, connectionInfo);
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/whatsapp/connect') {
    try {
      return respond(response, 200, await connectionManager.start());
    } catch (error) {
      return respond(response, 500, { error: error.message });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/settings/groups') {
    const missingNames = botSettingsModel.getGroupSettings().history
      .filter(group => !group.name || group.name === group.id || group.name === 'Grup awal');
    await Promise.all(missingNames.map(async group => {
      const name = await readGroupName(connectionManager, group.id);
      if (name) botSettingsModel.updateGroupName(group.id, name);
    }));
    return respond(response, 200, botSettingsModel.getGroupSettings());
  }
  if (request.method === 'PUT' && url.pathname === '/api/settings/groups') {
    try { return respond(response, 200, botSettingsModel.updateGroupSettings(await readJson(request))); }
    catch (error) { return respond(response, 400, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/backup/export') {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `aibot-backup-${user.username}-${dateStamp}.json`;
    const payload = JSON.stringify(buildBackupPayload(reminderModel, aiStyleModel, botSettingsModel), null, 2);
    return respond(response, 200, payload, 'application/json; charset=utf-8', {
      'content-disposition': `attachment; filename="${filename}"`
    });
  }
  if (request.method === 'POST' && url.pathname === '/api/backup/import') {
    try {
      const body = await readJson(request, MAX_IMPORT_BYTES);
      const data = body?.backup && typeof body.backup === 'object' ? body.backup : body;
      const mode = body?.mode === 'merge' ? 'merge' : 'replace';
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Isi file backup harus berupa objek JSON.');
      }
      if (data.format !== BACKUP_FORMAT) {
        throw new Error('Format file tidak dikenali sebagai backup AiBot.');
      }
      const imported = {};
      if (typeof data.globallyEnabled === 'boolean') {
        reminderModel.state.enabled = data.globallyEnabled;
        reminderModel.saveState();
        imported.globallyEnabled = reminderModel.state.enabled;
      }
      if (Array.isArray(data.reminders)) {
        imported.reminders = reminderModel.importReminders(data.reminders, { mode }).length;
      }
      if (data.prayerReminder && typeof data.prayerReminder === 'object') {
        reminderModel.savePrayerReminderSettings(data.prayerReminder);
        imported.prayerReminder = true;
      }
      if (data.aiStyle && typeof data.aiStyle === 'object' && typeof data.aiStyle.styleInstruction === 'string') {
        aiStyleModel.saveAiStyleSettings({ styleInstruction: data.aiStyle.styleInstruction });
        imported.aiStyle = true;
      }
      if (data.groupSettings && typeof data.groupSettings === 'object') {
        botSettingsModel.importGroupSettings(data.groupSettings);
        imported.groupSettings = true;
      }
      syncSchedules();
      return respond(response, 200, { success: true, imported });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/history/search') {
    const query = String(url.searchParams.get('q') || '').trim().slice(0, 120);
    const limit = Number.parseInt(url.searchParams.get('limit') || '30', 10) || 30;
    const targetGroup = botSettingsModel.getTargetGroup();
    if (!targetGroup) {
      return respond(response, 200, { targetGroup: '', query, summary: '', messages: [] });
    }
    const result = chatHistoryModel.searchGroupChatHistory(targetGroup, query, limit);
    return respond(response, 200, { targetGroup, query, ...result });
  }
  if (request.method === 'GET' && url.pathname === '/api/settings/ai-style') {
    return respond(response, 200, aiStyleModel.getAiStyleSettings());
  }
  if (request.method === 'PUT' && url.pathname === '/api/settings/ai-style') {
    try { return respond(response, 200, aiStyleModel.saveAiStyleSettings(await readJson(request))); }
    catch (error) { return respond(response, 400, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/groups/manual') {
    try {
      const data = await readJson(request);
      const groupId = String(data.groupId || '').trim();
      if (!/^[0-9-]+@g\.us$/.test(groupId)) throw new Error('ID grup harus berupa angka dan berakhiran @g.us.');
      const name = String(data.name || '').trim() || await readGroupName(connectionManager, groupId);
      const current = botSettingsModel.getGroupSettings();
      botSettingsModel.registerGroupFromCommand(groupId, name);
      return respond(response, 200, botSettingsModel.updateGroupSettings({ targetId: groupId, locked: current.locked }));
    } catch (error) { return respond(response, 400, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/whatsapp/add') {
    try { return respond(response, 200, await connectionManager.addAccount()); }
    catch (error) { return respond(response, 500, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/whatsapp/select') {
    try {
      const data = await readJson(request);
      return respond(response, 200, await connectionManager.switchAccount(String(data.accountId || '')));
    } catch (error) { return respond(response, 400, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/whatsapp/unlink') {
    try { return respond(response, 200, await connectionManager.unlinkCurrent()); }
    catch (error) { return respond(response, 500, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/settings/whatsapp/remove') {
    try {
      const data = await readJson(request);
      return respond(response, 200, await connectionManager.removeAccount(String(data.accountId || '')));
    } catch (error) { return respond(response, 400, { error: error.message }); }
  }
  if (request.method === 'PATCH' && url.pathname === '/api/reminders/settings') {
    try {
      const data = await readJson(request);
      reminderModel.state.enabled = Boolean(data.enabled);
      reminderModel.saveState();
      return respond(response, 200, { globallyEnabled: reminderModel.state.enabled });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (request.method === 'POST' && url.pathname === '/api/reminders') {
    try {
      const reminder = reminderModel.createReminder(await readJson(request));
      syncSchedules();
      return respond(response, 201, reminder);
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (request.method === 'POST' && url.pathname === '/api/reminders/preview-variant') {
    try {
      const data = await readJson(request);
      const text = String(data.text || '').trim();
      if (!text) return respond(response, 400, { error: 'Teks pesan tidak boleh kosong.' });
      const variant = await reminderModel.createReminderVariant(text, 'Pratinjau variasi');
      return respond(response, 200, { original: text, variant });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  const testMatch = url.pathname.match(/^\/api\/reminders\/([a-z0-9_-]+)\/test$/i);
  if (testMatch && request.method === 'POST') {
    if (!connectionManager?.isReady()) {
      return respond(response, 400, { error: 'WhatsApp belum terhubung. Pastikan bot sudah siap.' });
    }
    try {
      const result = await reminderModel.testSendSpecificReminder(connectionManager.getClient(), testMatch[1]);
      return respond(response, 200, {
        success: true,
        message: `Pengingat "${result.name}" berhasil dikirim ke grup target.`
      });
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  const match = url.pathname.match(/^\/api\/reminders\/([a-z0-9_-]+)$/i);
  if (match && request.method === 'PUT') {
    try {
      const reminder = reminderModel.updateReminder(match[1], await readJson(request));
      if (!reminder) return respond(response, 404, { error: 'Pengingat tidak ditemukan.' });
      syncSchedules();
      return respond(response, 200, reminder);
    } catch (error) {
      return respond(response, 400, { error: error.message });
    }
  }
  if (match && request.method === 'DELETE') {
    if (!reminderModel.deleteReminder(match[1])) return respond(response, 404, { error: 'Pengingat tidak ditemukan.' });
    syncSchedules();
    return respond(response, 200, { deleted: true });
  }
  return respond(response, 404, { error: 'Halaman atau API tidak ditemukan.' });
}
