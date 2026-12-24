// Mengelola runtime bot WhatsApp, model data, dan jadwal terisolasi untuk setiap pengguna.
import fs from 'node:fs/promises';
import path from 'node:path';
import { authDir as rootAuthDir, stateDir as rootStateDir } from '../config.js';
import { getTenantDirs, listApprovedUsers } from '../models/userModel.js';
import { createBotSettingsModel, defaultBotSettingsModel } from '../models/botSettingsModel.js';
import { createAiStyleModel, defaultAiStyleModel } from '../models/aiStyleModel.js';
import { createAiConfigModel, defaultAiConfigModel } from '../models/aiConfigModel.js';
import { createMemoryModel, defaultMemoryModel } from '../models/memoryModel.js';
import { createReminderModel, defaultReminderModel } from '../models/reminderModel.js';
import { createChatHistoryModel, defaultChatHistoryModel } from '../models/chatHistoryModel.js';
import { createAiService, defaultAiService } from './aiService.js';
import { createMentionStore, defaultMentionStore } from './mentionService.js';
import { createReminderScheduler } from './reminderScheduler.js';
import { createWhatsAppConnectionManager } from './whatsappConnectionService.js';
import { notifyGroupIfUpdated } from './updateNoticeService.js';

export function createTenantManager() {
  const tenants = new Map();

  function getTenant(userId = 'admin') {
    const id = String(userId || 'admin');
    if (tenants.has(id)) return tenants.get(id);

    const isDefaultAdmin = id === 'admin';
    const dirs = getTenantDirs(id);

    const botSettingsModel = isDefaultAdmin
      ? defaultBotSettingsModel
      : createBotSettingsModel({ stateDir: dirs.stateDir, authDir: dirs.authDir, isDefaultAdmin: false });
    const aiStyleModel = isDefaultAdmin
      ? defaultAiStyleModel
      : createAiStyleModel({ stateDir: dirs.stateDir });
    const aiConfigModel = isDefaultAdmin
      ? defaultAiConfigModel
      : createAiConfigModel({ stateDir: dirs.stateDir, allowEnvFallback: false });
    const aiService = isDefaultAdmin
      ? defaultAiService
      : createAiService(aiConfigModel);
    const memoryModel = isDefaultAdmin
      ? defaultMemoryModel
      : createMemoryModel({ stateDir: dirs.stateDir, aiService });
    const reminderModel = isDefaultAdmin
      ? defaultReminderModel
      : createReminderModel({ stateDir: dirs.stateDir, botSettingsModel, aiService, isDefaultAdmin: false });
    const chatHistoryModel = isDefaultAdmin
      ? defaultChatHistoryModel
      : createChatHistoryModel({ stateDir: dirs.stateDir, aiService });
    const mentionStore = isDefaultAdmin
      ? defaultMentionStore
      : createMentionStore({ stateDir: dirs.stateDir });

    const tenant = {
      userId: id,
      isDefaultAdmin,
      stateDir: dirs.stateDir,
      authDir: dirs.authDir,
      botSettingsModel,
      aiStyleModel,
      aiConfigModel,
      aiService,
      memoryModel,
      reminderModel,
      chatHistoryModel,
      mentionStore,
      scheduler: null,
      connectionManager: null
    };

    tenant.scheduler = createReminderScheduler(tenant);
    tenant.connectionManager = createWhatsAppConnectionManager(() => {
      const activeCount = reminderModel.getReminders().filter(r => r.enabled).length;
      console.log(`[${id}] Pengingat terjadwal: ${activeCount}. Grup: ${botSettingsModel.getTargetGroup() ? 'sudah dipilih' : 'belum dipilih'}.`);
      console.log(`[${id}] Provider AI: ${aiService.getProviderDisplayName()}`);
      if (!botSettingsModel.getTargetGroup()) {
        console.log(`[${id}] Kirim !idgrup di grup WhatsApp untuk memilih grup target.`);
      }
      if (isDefaultAdmin) {
        void notifyGroupIfUpdated(tenant.connectionManager.getClient(), () => tenant.connectionManager.isReady());
      }
    }, tenant);

    tenants.set(id, tenant);
    return tenant;
  }

  function startApprovedTenants() {
    const adminTenant = getTenant('admin');
    void adminTenant.connectionManager.start().catch(error => {
      console.error('[admin] Gagal memulai WhatsApp:', error);
    });

    for (const user of listApprovedUsers()) {
      if (user.id === 'admin') continue;
      const tenant = getTenant(user.id);
      if (tenant.connectionManager.hasSavedSession()) {
        void tenant.connectionManager.start().catch(error => {
          console.error(`[${user.id}] Gagal memulai WhatsApp:`, error);
        });
      }
    }
  }

  async function stopTenant(userId) {
    const tenant = tenants.get(userId);
    if (!tenant) return;
    try { await tenant.connectionManager.stop(); } catch (error) {
      console.warn(`[${userId}] Gagal menutup WhatsApp:`, error.message);
    }
    try { tenant.chatHistoryModel.closeChatHistoryDatabase(); } catch (error) {
      console.warn(`[${userId}] Gagal menutup arsip chat:`, error.message);
    }
    tenants.delete(userId);
  }

  async function deleteTenantData(userId) {
    if (userId === 'admin') throw new Error('Data admin utama tidak dapat dihapus.');
    await stopTenant(userId);
    const dirs = getTenantDirs(userId);
    const safeStateRoot = path.resolve(rootStateDir, 'users');
    const safeAuthRoot = path.resolve(rootAuthDir, 'users');
    const targetState = path.resolve(dirs.stateDir);
    const targetAuth = path.resolve(dirs.authDir);
    if (targetState.startsWith(`${safeStateRoot}${path.sep}`)) {
      await fs.rm(targetState, { recursive: true, force: true, maxRetries: 4 });
    }
    if (targetAuth.startsWith(`${safeAuthRoot}${path.sep}`)) {
      await fs.rm(targetAuth, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  async function stopAllTenants() {
    for (const userId of [...tenants.keys()]) {
      await stopTenant(userId);
    }
  }

  function getTenantSummary(userId) {
    const tenant = tenants.get(userId);
    if (!tenant) {
      return {
        connectionStatus: 'idle',
        phone: '',
        targetGroup: '',
        hasApiKey: false,
        activeReminderCount: 0
      };
    }
    const info = tenant.connectionManager.getInfo();
    return {
      connectionStatus: info.status,
      phone: info.phone || '',
      targetGroup: tenant.botSettingsModel.getTargetGroup() || '',
      hasApiKey: tenant.aiConfigModel.hasAnyApiKey(),
      activeReminderCount: tenant.reminderModel.getReminders().filter(r => r.enabled).length
    };
  }

  return {
    getTenant,
    startApprovedTenants,
    stopTenant,
    deleteTenantData,
    stopAllTenants,
    getTenantSummary,
    listActiveTenantIds: () => [...tenants.keys()]
  };
}
