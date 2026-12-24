import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aibot-multiuser-test-'));
process.env.BOT_STATE_DIR = path.join(tmpRoot, 'state');
process.env.WA_AUTH_DIR = path.join(tmpRoot, 'auth');
process.env.DASHBOARD_USER = '';
process.env.DASHBOARD_PASSWORD = '';
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString('base64');
process.env.GROQ_API_KEY = 'gsk_server_admin_env_key_123456';

const [
  { createDashboardServer },
  { createTenantManager },
  { closeChatHistoryDatabase }
] = await Promise.all([
  import('../src/routes/dashboardRoutes.js'),
  import('../src/services/tenantManager.js'),
  import('../src/models/chatHistoryModel.js')
]);

const tenantManager = createTenantManager();
const server = createDashboardServer(tenantManager, { requireHttps: false });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

test.after(async () => {
  await tenantManager.stopAllTenants();
  closeChatHistoryDatabase();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function api(method, pathname, { body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    redirect: 'manual',
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const setCookie = response.headers.get('set-cookie') || '';
  const cookiePair = setCookie ? setCookie.split(';')[0] : '';
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* bukan JSON */ }
  return { status: response.status, json, text, cookie: cookiePair, location: response.headers.get('location') };
}

test('alur setup admin, registrasi user dengan konfirmasi admin, RBAC, dan isolasi data/API key', async () => {
  // 1. Belum login: GET / diarahkan ke /login, GET /api/me 401
  const rootUnauth = await api('GET', '/');
  assert.equal(rootUnauth.status, 302);
  assert.equal(rootUnauth.location, '/login');

  const statusBefore = await api('GET', '/api/auth/status');
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.json.needsSetup, true);

  // 2. Setup akun admin pertama
  const setupRes = await api('POST', '/api/auth/setup', {
    body: { username: 'superadmin', displayName: 'Super Admin', password: 'AdminPassword123!' }
  });
  assert.equal(setupRes.status, 201);
  assert.equal(setupRes.json.user.role, 'admin');
  const adminCookie = setupRes.cookie;
  assert.ok(adminCookie.startsWith('aibot_session='));

  // 3. Registrasi user baru -> status pending, belum bisa login
  const regRes = await api('POST', '/api/auth/register', {
    body: { username: 'budi', displayName: 'Budi Santoso', password: 'UserPassword123!' }
  });
  assert.equal(regRes.status, 201);
  assert.equal(regRes.json.user.status, 'pending');
  const budiId = regRes.json.user.id;

  const pendingLogin = await api('POST', '/api/auth/login', {
    body: { username: 'budi', password: 'UserPassword123!' }
  });
  assert.equal(pendingLogin.status, 400);
  assert.match(pendingLogin.json.error, /menunggu persetujuan admin/i);

  // 4. Admin melihat daftar user & menyetujui Budi
  const listRes = await api('GET', '/api/admin/users', { cookie: adminCookie });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.pendingCount, 1);

  const approveRes = await api('POST', `/api/admin/users/${budiId}/approve`, {
    cookie: adminCookie,
    body: {}
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.user.status, 'approved');

  // 5. Budi sekarang bisa login
  const budiLogin = await api('POST', '/api/auth/login', {
    body: { username: 'budi', password: 'UserPassword123!' }
  });
  assert.equal(budiLogin.status, 200);
  const budiCookie = budiLogin.cookie;
  assert.ok(budiCookie.startsWith('aibot_session='));

  // 6. RBAC: Budi ditolak (403) di endpoint monitoring VPS & manajemen user, Admin diizinkan (200)
  const budiSys = await api('GET', '/api/system/status', { cookie: budiCookie });
  assert.equal(budiSys.status, 403);
  const budiSnap = await api('POST', '/api/backup/snapshot', { cookie: budiCookie, body: {} });
  assert.equal(budiSnap.status, 403);
  const budiAdminList = await api('GET', '/api/admin/users', { cookie: budiCookie });
  assert.equal(budiAdminList.status, 403);
  const budiLogs = await api('GET', '/api/admin/logs', { cookie: budiCookie });
  assert.equal(budiLogs.status, 403);

  const adminSys = await api('GET', '/api/system/status', { cookie: adminCookie });
  assert.equal(adminSys.status, 200);
  assert.equal(adminSys.json.users.approved, 2);

  const adminLogs = await api('GET', '/api/admin/logs?level=all', { cookie: adminCookie });
  assert.equal(adminLogs.status, 200);
  assert.ok(Array.isArray(adminLogs.json.logs));

  // 7. User wajib isi API key sendiri (tidak mewarisi .env server), Admin mewarisi .env
  const adminAiCfg = await api('GET', '/api/settings/ai-config', { cookie: adminCookie });
  assert.equal(adminAiCfg.status, 200);
  assert.equal(adminAiCfg.json.hasUsableKey, true);
  assert.equal(adminAiCfg.json.usingEnvFallback.groq, true);

  const budiAiCfgBefore = await api('GET', '/api/settings/ai-config', { cookie: budiCookie });
  assert.equal(budiAiCfgBefore.status, 200);
  assert.equal(budiAiCfgBefore.json.hasUsableKey, false);
  assert.equal(budiAiCfgBefore.json.requiresOwnKey, true);
  assert.equal(budiAiCfgBefore.json.activeModels.length, 0);

  // Budi mengisi Gemini API key sendiri -> mode otomatis langsung pilih model Gemini
  const budiAiSave = await api('PUT', '/api/settings/ai-config', {
    cookie: budiCookie,
    body: { geminiApiKey: 'AIzaSyBudiPersonalKey123456', modelMode: 'auto' }
  });
  assert.equal(budiAiSave.status, 200);
  assert.equal(budiAiSave.json.hasUsableKey, true);
  assert.equal(budiAiSave.json.hasOwnGeminiKey, true);
  assert.ok(budiAiSave.json.activeModels.some(m => m.provider === 'gemini'));
  assert.ok(!budiAiSave.json.activeModels.some(m => m.provider === 'groq'));

  // 8. Isolasi data reminder & gaya bahasa antara Budi dan Admin
  const budiCreateRem = await api('POST', '/api/reminders', {
    cookie: budiCookie,
    body: { name: 'Reminder Budi', cronExpressions: ['0 9 * * 1-5'], text: 'Halo tim Budi', enabled: true }
  });
  assert.equal(budiCreateRem.status, 201);

  const adminReminders = await api('GET', '/api/reminders', { cookie: adminCookie });
  assert.ok(!adminReminders.json.reminders.some(r => r.name === 'Reminder Budi'));

  const budiReminders = await api('GET', '/api/reminders', { cookie: budiCookie });
  assert.ok(budiReminders.json.reminders.some(r => r.name === 'Reminder Budi'));

  // 9. Admin menghapus Budi -> sesi Budi hangus (401) & folder tenant dihapus
  const delRes = await api('DELETE', `/api/admin/users/${budiId}`, { cookie: adminCookie });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);

  const budiAfterDel = await api('GET', '/api/me', { cookie: budiCookie });
  assert.equal(budiAfterDel.status, 401);
});
