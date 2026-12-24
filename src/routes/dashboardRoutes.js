// Route HTTP dashboard multi-user, autentikasi sesi cookie, dan proteksi RBAC.
import fs from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { handleDashboardRequest } from '../controllers/dashboardController.js';
import {
  authenticateUser, createSession, deleteSession, getSessionUser,
  needsInitialSetup, registerUser, setupInitialAdmin
} from '../models/userModel.js';

const authViewPath = fileURLToPath(new URL('../views/auth.html', import.meta.url));
const SESSION_COOKIE_NAME = 'aibot_session';
const MAX_AUTH_BYTES = 8 * 1024;

function parseCookies(cookieHeader = '') {
  const result = {};
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

function buildSessionCookie(token, { secure = false, clear = false } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${7 * 24 * 60 * 60}`
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function resolveAuthenticatedUser(request) {
  const cookies = parseCookies(request.headers.cookie || '');
  const token = cookies[SESSION_COOKIE_NAME];
  if (token) {
    const user = getSessionUser(token);
    if (user) return { user, sessionToken: token };
  }
  // Fallback Basic Auth untuk klien CLI/otomatisasi bila kredensial dikirim.
  const header = request.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator > 0) {
      try {
        const user = authenticateUser(decoded.slice(0, separator), decoded.slice(separator + 1));
        return { user, sessionToken: '' };
      } catch {
        return { user: null, sessionToken: '' };
      }
    }
  }
  return { user: null, sessionToken: '' };
}

function isSameOriginMutation(request) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return true;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    const forwardedProto = String(request.headers['x-forwarded-proto'] || (request.socket.encrypted ? 'https' : 'http'))
      .split(',')[0].trim().toLowerCase();
    return parsedOrigin.host.toLowerCase() === forwardedHost.toLowerCase()
      && parsedOrigin.protocol === `${forwardedProto}:`;
  } catch {
    return false;
  }
}

function isSecureRequest(request) {
  const forwardedProto = String(request.headers['x-forwarded-proto'] || '')
    .split(',')[0].trim().toLowerCase();
  return request.socket.encrypted === true || forwardedProto === 'https';
}

function setDashboardSecurityHeaders(response) {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('content-security-policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
}

async function readJsonBody(request) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_AUTH_BYTES) throw new Error('Ukuran data terlalu besar.');
  }
  try { return JSON.parse(raw || '{}'); } catch { throw new Error('Format JSON tidak valid.'); }
}

function sendJson(response, status, body, extraHeaders = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  response.end(JSON.stringify(body));
}

export function createDashboardServer(tenantManager, options = {}) {
  const requireHttps = options.requireHttps === true;

  return createServer(async (request, response) => {
    setDashboardSecurityHeaders(response);
    const secureRequest = isSecureRequest(request);
    if (secureRequest) response.setHeader('strict-transport-security', 'max-age=31536000');

    if (requireHttps && !secureRequest) {
      response.writeHead(426, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Dashboard harus dibuka melalui HTTPS.');
      return;
    }

    if (!isSameOriginMutation(request)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Permintaan lintas situs ditolak.');
      return;
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)
      && !String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      response.writeHead(415, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Perubahan dashboard harus memakai JSON.');
      return;
    }

    const url = new URL(request.url, 'http://127.0.0.1');
    const { user, sessionToken } = resolveAuthenticatedUser(request);

    try {
      // Halaman login / registrasi publik
      if (request.method === 'GET' && url.pathname === '/login') {
        if (user) {
          response.writeHead(302, { location: '/', 'cache-control': 'no-store' });
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(fs.readFileSync(authViewPath, 'utf8'));
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/auth/status') {
        return sendJson(response, 200, {
          needsSetup: needsInitialSetup(),
          authenticated: Boolean(user),
          user: user || null
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/setup') {
        const body = await readJsonBody(request);
        const admin = setupInitialAdmin(body);
        const session = createSession(admin.id);
        return sendJson(response, 201, { user: admin }, {
          'set-cookie': buildSessionCookie(session.token, { secure: secureRequest })
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/login') {
        const body = await readJsonBody(request);
        const loggedIn = authenticateUser(body.username, body.password);
        const session = createSession(loggedIn.id);
        return sendJson(response, 200, { user: loggedIn }, {
          'set-cookie': buildSessionCookie(session.token, { secure: secureRequest })
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/register') {
        const body = await readJsonBody(request);
        const created = registerUser(body);
        return sendJson(response, 201, {
          user: created,
          message: 'Pendaftaran berhasil! Akun Anda menunggu konfirmasi dari admin sebelum bisa login.'
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
        if (sessionToken) deleteSession(sessionToken);
        return sendJson(response, 200, { success: true }, {
          'set-cookie': buildSessionCookie('', { secure: secureRequest, clear: true })
        });
      }

      // Semua rute lain memerlukan login
      if (!user) {
        if (url.pathname.startsWith('/api/')) {
          return sendJson(response, 401, { error: 'Silakan login terlebih dahulu.' });
        }
        response.writeHead(302, { location: '/login', 'cache-control': 'no-store' });
        response.end();
        return;
      }

      // Proteksi RBAC khusus admin
      const isAdminOnlyPath = url.pathname === '/api/system/status'
        || url.pathname === '/api/backup/snapshot'
        || url.pathname.startsWith('/api/admin/');
      if (isAdminOnlyPath && user.role !== 'admin') {
        return sendJson(response, 403, { error: 'Akses ditolak. Fitur ini khusus untuk admin.' });
      }

      const tenant = tenantManager.getTenant(user.id);
      await handleDashboardRequest(
        request,
        response,
        () => tenant.connectionManager.syncSchedules(),
        () => tenant.connectionManager.getInfo(),
        tenant.connectionManager,
        { user, tenant, tenantManager }
      );
    } catch (error) {
      if (error.message && !response.headersSent && url.pathname.startsWith('/api/auth/')) {
        return sendJson(response, 400, { error: error.message });
      }
      console.error('Kesalahan dashboard:', error);
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'Terjadi error pada dashboard.' });
      }
    }
  });
}
