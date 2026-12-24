// Penangkap log terminal (info/warn/error) di memori untuk pemantauan admin di dashboard.
import util from 'node:util';

const MAX_LOG_ENTRIES = 300;
const logs = [];
let nextId = 1;
let installed = false;

function redactSensitive(text) {
  return String(text || '')
    .replace(/data:image\/[^;\s]+;base64,[A-Za-z0-9+/=]+/gi, '[gambar base64]')
    .replace(/\b(?:Bearer\s+|gsk_|AIza|sk-|gh[pousr]_)[A-Za-z0-9._-]{10,}/gi, '[redacted]')
    .slice(0, 1500);
}

function record(level, args) {
  const formatted = util.format(...args);
  const message = redactSensitive(formatted).trim();
  if (!message) return;
  logs.push({
    id: nextId++,
    timestamp: new Date().toISOString(),
    level,
    message
  });
  if (logs.length > MAX_LOG_ENTRIES) {
    logs.splice(0, logs.length - MAX_LOG_ENTRIES);
  }
}

export function installLogCapture() {
  if (installed) return;
  installed = true;

  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };

  console.log = (...args) => {
    record('info', args);
    original.log(...args);
  };
  console.info = (...args) => {
    record('info', args);
    original.info(...args);
  };
  console.warn = (...args) => {
    record('warn', args);
    original.warn(...args);
  };
  console.error = (...args) => {
    record('error', args);
    original.error(...args);
  };
}

export function getLogs({ level = 'all', limit = 150, search = '' } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_LOG_ENTRIES, Number.parseInt(limit, 10) || 150));
  const cleanLevel = String(level || 'all').toLowerCase();
  const needle = String(search || '').trim().toLowerCase();

  let filtered = logs;
  if (cleanLevel === 'error' || cleanLevel === 'warn' || cleanLevel === 'info') {
    filtered = filtered.filter(item => item.level === cleanLevel);
  } else if (cleanLevel === 'issues') {
    filtered = filtered.filter(item => item.level === 'error' || item.level === 'warn');
  }
  if (needle) {
    filtered = filtered.filter(item => item.message.toLowerCase().includes(needle));
  }

  return {
    logs: filtered.slice(-safeLimit).reverse(),
    total: logs.length,
    errorCount: logs.filter(item => item.level === 'error').length,
    warnCount: logs.filter(item => item.level === 'warn').length
  };
}

export function clearLogs() {
  logs.length = 0;
}
