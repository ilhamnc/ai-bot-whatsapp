// Model pengguna, peran (admin/user), persetujuan registrasi, dan sesi login dashboard.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { authDir as rootAuthDir, stateDir as rootStateDir } from '../config.js';
import { readSecureJson, writeSecureJson } from '../services/encryptionService.js';

const usersFile = path.join(rootStateDir, 'users.json');
const sessionsFile = path.join(rootStateDir, 'sessions.json');
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const USER_ID_PATTERN = /^(?:admin|u_[a-f0-9]{16})$/;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = Buffer.from(scryptSync(String(password), salt, 64).toString('hex'), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function validateCredentials({ username, displayName, password }) {
  const cleanUsername = normalizeUsername(username);
  if (!USERNAME_PATTERN.test(cleanUsername)) {
    throw new Error('Username harus 3–32 karakter (huruf kecil, angka, titik, garis bawah, atau tanda hubung).');
  }
  const cleanName = String(displayName || cleanUsername).trim().slice(0, 60);
  if (!cleanName) {
    throw new Error('Nama tampilan wajib diisi.');
  }
  const rawPassword = String(password || '');
  if (rawPassword.length < MIN_PASSWORD_LENGTH || rawPassword.length > 128) {
    throw new Error(`Password harus ${MIN_PASSWORD_LENGTH}–128 karakter.`);
  }
  return { username: cleanUsername, displayName: cleanName, password: rawPassword };
}

function toPublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt || null,
    approvedAt: user.approvedAt || null,
    approvedBy: user.approvedBy || null,
    lastLoginAt: user.lastLoginAt || null
  };
}

function loadUsersFromDisk() {
  const saved = readSecureJson(usersFile, null);
  const list = Array.isArray(saved?.users) ? saved.users.filter(item => item && USER_ID_PATTERN.test(String(item.id || ''))) : [];
  if (list.length > 0) return list;

  // Bootstrap admin otomatis dari .env bila tersedia agar instalasi lama langsung jalan.
  const envUser = normalizeUsername(process.env.DASHBOARD_USER || '');
  const envPass = String(process.env.DASHBOARD_PASSWORD || '');
  if (envUser && envPass) {
    const safeUsername = USERNAME_PATTERN.test(envUser) ? envUser : 'admin';
    const { salt, hash } = hashPassword(envPass);
    const now = new Date().toISOString();
    const seeded = [{
      id: 'admin',
      username: safeUsername,
      displayName: 'Administrator',
      role: 'admin',
      status: 'approved',
      passwordSalt: salt,
      passwordHash: hash,
      createdAt: now,
      approvedAt: now,
      approvedBy: 'system',
      lastLoginAt: null
    }];
    fs.mkdirSync(rootStateDir, { recursive: true });
    writeSecureJson(usersFile, { users: seeded });
    return seeded;
  }
  return [];
}

function loadSessionsFromDisk() {
  const saved = readSecureJson(sessionsFile, null);
  const now = Date.now();
  const map = new Map();
  if (saved && typeof saved === 'object') {
    for (const [token, entry] of Object.entries(saved)) {
      if (entry && typeof entry.userId === 'string' && Number(entry.expiresAt) > now) {
        map.set(token, { userId: entry.userId, expiresAt: Number(entry.expiresAt) });
      }
    }
  }
  return map;
}

let users = loadUsersFromDisk();
const sessions = loadSessionsFromDisk();

function saveUsers() {
  fs.mkdirSync(rootStateDir, { recursive: true });
  writeSecureJson(usersFile, { users });
}

function saveSessions() {
  fs.mkdirSync(rootStateDir, { recursive: true });
  const now = Date.now();
  for (const [token, entry] of sessions.entries()) {
    if (entry.expiresAt <= now) sessions.delete(token);
  }
  writeSecureJson(sessionsFile, Object.fromEntries(sessions));
}

export function isValidUserId(userId) {
  return USER_ID_PATTERN.test(String(userId || ''));
}

export function getTenantDirs(userId) {
  const id = String(userId || 'admin');
  if (!isValidUserId(id)) throw new Error('ID pengguna tidak valid.');
  if (id === 'admin') {
    return { stateDir: rootStateDir, authDir: rootAuthDir };
  }
  return {
    stateDir: path.join(rootStateDir, 'users', id),
    authDir: path.join(rootAuthDir, 'users', id)
  };
}

export function hasAnyAdmin() {
  return users.some(user => user.role === 'admin' && user.status === 'approved');
}

export function needsInitialSetup() {
  return !hasAnyAdmin();
}

export function setupInitialAdmin(input) {
  if (hasAnyAdmin()) {
    throw new Error('Akun admin sudah dibuat. Silakan login.');
  }
  const { username, displayName, password } = validateCredentials(input);
  if (users.some(user => user.username === username)) {
    throw new Error('Username sudah digunakan.');
  }
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const admin = {
    id: 'admin',
    username,
    displayName,
    role: 'admin',
    status: 'approved',
    passwordSalt: salt,
    passwordHash: hash,
    createdAt: now,
    approvedAt: now,
    approvedBy: 'setup',
    lastLoginAt: null
  };
  users.unshift(admin);
  saveUsers();
  return toPublicUser(admin);
}

export function registerUser(input) {
  if (!hasAnyAdmin()) {
    throw new Error('Admin utama belum dibuat. Lakukan setup admin terlebih dahulu.');
  }
  const { username, displayName, password } = validateCredentials(input);
  if (users.some(user => user.username === username)) {
    throw new Error('Username sudah terdaftar. Pilih username lain.');
  }
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const user = {
    id: `u_${randomBytes(8).toString('hex')}`,
    username,
    displayName,
    role: 'user',
    status: 'pending',
    passwordSalt: salt,
    passwordHash: hash,
    createdAt: now,
    approvedAt: null,
    approvedBy: null,
    lastLoginAt: null
  };
  users.push(user);
  saveUsers();
  return toPublicUser(user);
}

export function authenticateUser(username, password) {
  const cleanUsername = normalizeUsername(username);
  const found = users.find(user => user.username === cleanUsername);
  if (!found || !verifyPassword(password, found.passwordSalt, found.passwordHash)) {
    throw new Error('Username atau password salah.');
  }
  if (found.status === 'pending') {
    throw new Error('Akun Anda masih menunggu persetujuan admin.');
  }
  if (found.status === 'rejected') {
    throw new Error('Pendaftaran akun Anda ditolak oleh admin.');
  }
  if (found.status === 'disabled') {
    throw new Error('Akun Anda sedang dinonaktifkan oleh admin.');
  }
  found.lastLoginAt = new Date().toISOString();
  saveUsers();
  return toPublicUser(found);
}

export function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, { userId, expiresAt });
  saveSessions();
  return { token, expiresAt };
}

export function getSessionUser(token) {
  if (!token || typeof token !== 'string') return null;
  const entry = sessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(token);
    saveSessions();
    return null;
  }
  const found = users.find(user => user.id === entry.userId);
  if (!found || found.status !== 'approved') return null;
  return toPublicUser(found);
}

export function deleteSession(token) {
  if (!token) return;
  if (sessions.delete(token)) saveSessions();
}

export function deleteUserSessions(userId) {
  let changed = false;
  for (const [token, entry] of sessions.entries()) {
    if (entry.userId === userId) {
      sessions.delete(token);
      changed = true;
    }
  }
  if (changed) saveSessions();
}

export function getUserById(userId) {
  return toPublicUser(users.find(user => user.id === userId) || null);
}

export function listUsers() {
  return users.map(toPublicUser);
}

export function listApprovedUsers() {
  return users.filter(user => user.status === 'approved').map(toPublicUser);
}

export function countPendingUsers() {
  return users.filter(user => user.status === 'pending').length;
}

export function approveUser(userId, adminId = 'admin') {
  const found = users.find(user => user.id === userId);
  if (!found) throw new Error('Pengguna tidak ditemukan.');
  if (found.role === 'admin') return toPublicUser(found);
  found.status = 'approved';
  found.approvedAt = new Date().toISOString();
  found.approvedBy = adminId;
  saveUsers();
  return toPublicUser(found);
}

export function rejectUser(userId, adminId = 'admin') {
  const found = users.find(user => user.id === userId);
  if (!found) throw new Error('Pengguna tidak ditemukan.');
  if (found.role === 'admin') throw new Error('Akun admin utama tidak dapat ditolak.');
  found.status = 'rejected';
  found.approvedBy = adminId;
  deleteUserSessions(userId);
  saveUsers();
  return toPublicUser(found);
}

export function setUserDisabled(userId, disabled) {
  const found = users.find(user => user.id === userId);
  if (!found) throw new Error('Pengguna tidak ditemukan.');
  if (found.role === 'admin') throw new Error('Akun admin utama tidak dapat dinonaktifkan.');
  found.status = disabled ? 'disabled' : 'approved';
  if (disabled) deleteUserSessions(userId);
  saveUsers();
  return toPublicUser(found);
}

export function deleteUser(userId) {
  const index = users.findIndex(user => user.id === userId);
  if (index < 0) throw new Error('Pengguna tidak ditemukan.');
  if (users[index].role === 'admin') throw new Error('Akun admin utama tidak dapat dihapus.');
  const [removed] = users.splice(index, 1);
  deleteUserSessions(userId);
  saveUsers();
  return toPublicUser(removed);
}
