// Backup otomatis harian file konfigurasi terenkripsi dan arsip SQLite ke disk server.
import fs from 'node:fs';
import path from 'node:path';
import cron from 'node-cron';
import { TZ, stateDir } from '../config.js';
import { createChatHistorySnapshot } from '../models/chatHistoryModel.js';

const STATE_BACKUP_FILES = [
  'reminder.json',
  'reminders.json',
  'bot-settings.json',
  'ai-style.json',
  'ai-memory.json',
  'update-notice.json',
  'bot-mention-ids.json'
];
const BACKUP_CRON = '15 3 * * *';
const SNAPSHOT_NAME_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{6}$/;

let backupTask = null;
let backupRunning = false;

function isAutoBackupEnabled() {
  const value = String(process.env.AUTO_BACKUP_ENABLED ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(value);
}

export function getBackupDir() {
  const configured = process.env.BACKUP_DIR?.trim();
  return path.resolve(configured || path.join(stateDir, 'backups'));
}

export function getBackupRetentionDays() {
  const parsed = Number.parseInt(process.env.BACKUP_RETENTION_DAYS || '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 14;
  return Math.min(90, parsed);
}

function formatSnapshotName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function getDirectorySizeBytes(targetDir, { excludeNames = [] } = {}) {
  let total = 0;
  const excluded = new Set(excludeNames);
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (dir === targetDir && excluded.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) {
        try { total += fs.statSync(fullPath).size; } catch { /* file baru saja berubah */ }
      }
    }
  };
  walk(targetDir);
  return total;
}

export function pruneOldBackups(now = Date.now()) {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) return 0;
  const retentionMs = getBackupRetentionDays() * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SNAPSHOT_NAME_PATTERN.test(entry.name)) continue;
    const fullPath = path.join(backupDir, entry.name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(fullPath).mtimeMs; } catch { continue; }
    if ((now - mtimeMs) > retentionMs) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

export function runAutoBackup() {
  if (backupRunning) throw new Error('Backup sedang berjalan.');
  backupRunning = true;
  try {
    const backupDir = getBackupDir();
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshotName = formatSnapshotName();
    const snapshotDir = path.join(backupDir, snapshotName);
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });

    const copiedFiles = [];
    let totalBytes = 0;

    for (const filename of STATE_BACKUP_FILES) {
      const source = path.join(stateDir, filename);
      if (!fs.existsSync(source)) continue;
      const destination = path.join(snapshotDir, filename);
      fs.copyFileSync(source, destination);
      try { fs.chmodSync(destination, 0o600); } catch { /* Windows tidak memakai mode POSIX. */ }
      totalBytes += fs.statSync(destination).size;
      copiedFiles.push(filename);
    }

    const dbSource = path.join(stateDir, 'chat-history.sqlite');
    if (fs.existsSync(dbSource)) {
      const dbDest = path.join(snapshotDir, 'chat-history.sqlite');
      createChatHistorySnapshot(dbDest);
      try { fs.chmodSync(dbDest, 0o600); } catch { /* Windows tidak memakai mode POSIX. */ }
      totalBytes += fs.statSync(dbDest).size;
      copiedFiles.push('chat-history.sqlite');
    }

    const manifest = {
      name: snapshotName,
      createdAt: new Date().toISOString(),
      files: copiedFiles,
      totalBytes
    };
    fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const pruned = pruneOldBackups();
    return { ...manifest, pruned };
  } finally {
    backupRunning = false;
  }
}

export function getBackupStatus() {
  const backupDir = getBackupDir();
  const snapshots = [];
  if (fs.existsSync(backupDir)) {
    for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SNAPSHOT_NAME_PATTERN.test(entry.name)) continue;
      const fullPath = path.join(backupDir, entry.name);
      const manifestPath = path.join(fullPath, 'manifest.json');
      let manifest = null;
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* fallback ke stat */ }
      let createdAt = manifest?.createdAt || null;
      let totalBytes = Number(manifest?.totalBytes || 0);
      if (!createdAt || !totalBytes) {
        try {
          const stat = fs.statSync(fullPath);
          createdAt ??= stat.mtime.toISOString();
          if (!totalBytes) totalBytes = getDirectorySizeBytes(fullPath);
        } catch { continue; }
      }
      snapshots.push({ name: entry.name, createdAt, totalBytes, files: manifest?.files || [] });
    }
  }
  snapshots.sort((a, b) => b.name.localeCompare(a.name));
  return {
    enabled: isAutoBackupEnabled(),
    retentionDays: getBackupRetentionDays(),
    directory: backupDir,
    count: snapshots.length,
    totalBytes: getDirectorySizeBytes(backupDir),
    latest: snapshots[0] || null
  };
}

export function startAutoBackupSchedule() {
  if (backupTask) return backupTask;
  if (!isAutoBackupEnabled()) return null;
  backupTask = cron.schedule(BACKUP_CRON, () => {
    try {
      const result = runAutoBackup();
      console.log(`[BACKUP] Snapshot harian selesai (${result.name}, ${result.files.length} file, ${result.pruned} lama dihapus).`);
    } catch (error) {
      console.error('[BACKUP] Snapshot harian gagal:', error.message);
    }
  }, { timezone: TZ });
  return backupTask;
}

export function stopAutoBackupSchedule() {
  if (!backupTask) return;
  backupTask.stop();
  backupTask = null;
}
