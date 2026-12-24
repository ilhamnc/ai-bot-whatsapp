// Mengelola beberapa sesi WhatsApp per pengguna tanpa menghapus sesi saat berpindah akun.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { authDir as defaultAuthDir } from '../config.js';
import { defaultBotSettingsModel } from '../models/botSettingsModel.js';
import { defaultMemoryModel } from '../models/memoryModel.js';
import { attachMessageRoutes } from '../routes/messageRoutes.js';
import { createReminderScheduler } from './reminderScheduler.js';
import { BaileysClient } from './baileysClient.js';

export function createWhatsAppConnectionManager(onReady, tenant = {}) {
  const authDir = tenant.authDir || defaultAuthDir;
  const botSettingsModel = tenant.botSettingsModel || defaultBotSettingsModel;
  const memoryModel = tenant.memoryModel || defaultMemoryModel;
  const scheduler = tenant.scheduler || createReminderScheduler(tenant);
  const label = tenant.userId || 'admin';

  let client = null;
  let ready = false;
  let status = 'idle';
  let qrDataUrl = null;
  let operation = Promise.resolve();

  function runSequentially(task) {
    const next = operation.catch(() => {}).then(task);
    operation = next;
    return next;
  }

  function getInfo() {
    const activeAccountId = botSettingsModel.getActiveAccountId();
    const accounts = botSettingsModel.getAccountProfiles();
    return {
      status, qrDataUrl, activeAccountId,
      accounts,
      phone: accounts.find(account => account.id === activeAccountId)?.phone || ''
    };
  }

  function hasSavedSession() {
    const activeAccountId = botSettingsModel.getActiveAccountId();
    return existsSync(path.join(authDir, `baileys-${activeAccountId}`, 'creds.json'));
  }

  async function stopCurrentClient() {
    scheduler.stopReminderSchedules();
    const oldClient = client;
    client = null;
    ready = false;
    qrDataUrl = null;
    status = 'idle';
    if (oldClient) {
      try { await oldClient.destroy(); }
      catch (error) { console.warn(`[${label}] Sesi WhatsApp lama belum dapat ditutup bersih:`, error.message); }
    }
  }

  function startActiveClient() {
    const accountId = botSettingsModel.getActiveAccountId();
    if (!existsSync(path.join(authDir, `baileys-${accountId}`, 'creds.json'))
      && botSettingsModel.getAccountProfiles().some(account => account.id === accountId && account.linked)) {
      botSettingsModel.markAccountUnlinked(accountId);
    }
    const nextClient = new BaileysClient(accountId, authDir);
    client = nextClient;
    status = 'connecting';
    qrDataUrl = null;
    ready = false;
    let eventSequence = 0;

    const setConnectionState = (nextStatus, { isReady = false, nextQr = null } = {}) => {
      eventSequence += 1;
      ready = isReady;
      status = nextStatus;
      qrDataUrl = nextQr;
    };

    nextClient.on('connecting', () => {
      if (client !== nextClient) return;
      setConnectionState('connecting');
    });
    nextClient.on('qr', async qr => {
      if (client !== nextClient) return;
      const qrSequence = ++eventSequence;
      try {
        const image = await QRCode.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 2, width: 320 });
        if (client !== nextClient || qrSequence !== eventSequence) return;
        ready = false;
        status = 'qr';
        qrDataUrl = image;
      } catch (error) {
        if (client !== nextClient || qrSequence !== eventSequence) return;
        setConnectionState('error');
        console.error(`[${label}] Gagal membuat QR WhatsApp:`, error.message);
      }
    });
    nextClient.on('ready', () => {
      if (client !== nextClient) return;
      setConnectionState('ready', { isReady: true });
      const phone = nextClient.info?.wid?.user || '';
      botSettingsModel.rememberConnectedAccount(accountId, phone);
      memoryModel.clearExpiredMemories();
      console.log(`[${label}] AiBot WhatsApp terhubung.`);
      onReady?.();
    });
    nextClient.on('disconnected', reason => {
      if (client !== nextClient) return;
      setConnectionState('disconnected');
      console.warn(`[${label}] WhatsApp terputus:`, reason);
    });
    nextClient.on('auth_failure', reason => {
      if (client !== nextClient) return;
      setConnectionState('error');
      console.error(`[${label}] Autentikasi WhatsApp gagal (${reason || 'tidak diketahui'}).`);
    });

    attachMessageRoutes(nextClient, () => ready && client === nextClient, tenant);
    scheduler.syncReminderSchedules(nextClient, () => ready && client === nextClient);
    void nextClient.initialize().catch(error => {
      if (client !== nextClient) return;
      status = 'error';
      ready = false;
      console.error(`[${label}] Gagal memulai WhatsApp:`, error);
    });
  }

  async function switchTo(accountId) {
    if (!botSettingsModel.getAccountProfiles().some(account => account.id === accountId)) {
      throw new Error('Akun WhatsApp tidak ditemukan.');
    }
    if (accountId === botSettingsModel.getActiveAccountId() && client && ['ready', 'qr', 'connecting'].includes(status)) {
      return getInfo();
    }
    await stopCurrentClient();
    botSettingsModel.activateAccountProfile(accountId);
    startActiveClient();
    return getInfo();
  }

  async function removeCurrentAuth(accountId, oldClient, wasReady) {
    if (oldClient) {
      try {
        if (wasReady) await oldClient.logout();
        else await oldClient.destroy();
      } catch (error) {
        console.warn(`[${label}] Logout WhatsApp perlu pembersihan sesi lokal:`, error.message);
        try { await oldClient.destroy(); } catch { /* Koneksi mungkin sudah tertutup. */ }
      }
    }
    const root = path.resolve(authDir);
    for (const prefix of ['baileys-', 'session-']) {
      const sessionPath = path.resolve(root, `${prefix}${accountId}`);
      if (!sessionPath.startsWith(`${root}${path.sep}`)) throw new Error('Path sesi WhatsApp tidak valid.');
      await fs.rm(sessionPath, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  return {
    getInfo,
    hasSavedSession,
    getClient: () => client,
    isReady: () => ready,
    syncSchedules: () => {
      if (client) scheduler.syncReminderSchedules(client, () => ready);
    },
    start: () => runSequentially(async () => {
      if (client && ['ready', 'qr', 'connecting'].includes(status)) return getInfo();
      startActiveClient();
      return getInfo();
    }),
    switchAccount: accountId => runSequentially(() => switchTo(accountId)),
    addAccount: () => runSequentially(async () => {
      const account = botSettingsModel.addAccountProfile();
      return switchTo(account.id);
    }),
    unlinkCurrent: () => runSequentially(async () => {
      const accountId = botSettingsModel.getActiveAccountId();
      const oldClient = client;
      const wasReady = ready;
      scheduler.stopReminderSchedules();
      client = null;
      ready = false;
      status = 'connecting';
      qrDataUrl = null;
      await removeCurrentAuth(accountId, oldClient, wasReady);
      botSettingsModel.markAccountUnlinked(accountId);
      startActiveClient();
      return getInfo();
    }),
    removeAccount: accountId => runSequentially(async () => {
      if (!botSettingsModel.getAccountProfiles().some(account => account.id === accountId)) {
        throw new Error('Akun WhatsApp tidak ditemukan.');
      }
      const isActive = accountId === botSettingsModel.getActiveAccountId();
      if (isActive) {
        scheduler.stopReminderSchedules();
        const oldClient = client;
        const wasReady = ready;
        client = null;
        ready = false;
        status = 'connecting';
        qrDataUrl = null;
        await removeCurrentAuth(accountId, oldClient, wasReady);
      } else {
        await removeCurrentAuth(accountId, null, false);
      }
      botSettingsModel.removeAccountProfile(accountId);
      if (isActive) startActiveClient();
      return getInfo();
    }),
    stop: () => runSequentially(() => stopCurrentClient())
  };
}
