// Entry point: server dashboard multi-user, koneksi WhatsApp per pengguna, dan jadwal pengingat.
import { installLogCapture } from './src/services/logBufferService.js';
installLogCapture();

import cron from 'node-cron';
import { REMINDER_CRON, validateConfig } from './src/config.js';

try {
  validateConfig();
} catch (error) {
  console.error('[KONFIGURASI] Startup dihentikan. Perbaiki pengaturan berikut:');
  for (const message of error.message.split('\n')) console.error(`[KONFIGURASI] ${message.replace(/^-\s*/, '')}`);
  process.exit(1);
}

if (!cron.validate(REMINDER_CRON)) {
  console.error('[KONFIGURASI] Startup dihentikan: ekspresi cron bawaan tidak valid.');
  process.exit(1);
}

// Periksa konfigurasi sebelum memuat model yang membaca file terenkripsi saat import.
const [
  { getPrayerReminderSettings },
  { startAutoBackupSchedule, stopAutoBackupSchedule },
  { createTenantManager },
  { createDashboardServer },
  { needsInitialSetup }
] = await Promise.all([
  import('./src/models/reminderModel.js'),
  import('./src/services/autoBackupService.js'),
  import('./src/services/tenantManager.js'),
  import('./src/routes/dashboardRoutes.js'),
  import('./src/models/userModel.js')
]);

const tenantManager = createTenantManager();

const dashboardPort = Number(process.env.PORT || process.env.DASHBOARD_PORT || 3030);
const dashboardHost = process.env.DASHBOARD_HOST?.trim() || '127.0.0.1';
const isLocalDashboard = ['127.0.0.1', '::1', 'localhost'].includes(dashboardHost);

const dashboardServer = createDashboardServer(tenantManager, {
  requireHttps: !isLocalDashboard
});

dashboardServer.listen(dashboardPort, dashboardHost, () => {
  console.log(`Dashboard multi-user: http://${dashboardHost}:${dashboardPort}`);
  if (needsInitialSetup()) {
    console.log('Belum ada akun admin. Buka dashboard di browser untuk membuat akun admin pertama.');
  }
});

let isStopping = false;
async function shutdown(signal) {
  if (isStopping) return;
  isStopping = true;
  console.log(`Menghentikan bot (${signal})...`);
  try { stopAutoBackupSchedule(); } catch (error) { console.warn('Gagal menghentikan backup otomatis:', error.message); }
  try { await tenantManager.stopAllTenants(); } catch (error) { console.warn('Gagal menutup sesi tenant:', error.message); }
  dashboardServer.close(() => process.exit(0));
}
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

console.log(`Menyalakan bot multi-user... Zona waktu bawaan: ${getPrayerReminderSettings().timezone}.`);
startAutoBackupSchedule();
tenantManager.startApprovedTenants();
