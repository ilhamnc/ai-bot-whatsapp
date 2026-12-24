// Konfigurasi API key, mode pemilihan model (otomatis/custom), dan admin WA per pengguna.
import fs from 'node:fs';
import path from 'node:path';
import {
  AI_MODEL_CANDIDATES, GEMINI_API_KEY, GROQ_API_KEY, GROQ_BASE_URL,
  OPENAI_API_KEY, OPENAI_BASE_URL, stateDir as defaultStateDir
} from '../config.js';
import { readSecureJson, writeSecureJson } from '../services/encryptionService.js';

const GROQ_AUTO_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const GROQ_LOW_PRIORITY = ['allam-2-7b'];
const GEMINI_AUTO_MODELS = [
  'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
  'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'
];
const OPENAI_AUTO_MODELS = ['gpt-4o-mini', 'gpt-4.1-mini'];
const VISION_GROQ_MODELS = new Set(['qwen/qwen3.8-27b']);
const VISION_OPENAI_PATTERN = /^(?:gpt-4o|gpt-4\.1|o[134])/i;

function maskApiKey(key) {
  const clean = String(key || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function decorateCandidate(provider, model) {
  return {
    provider,
    model,
    id: `${provider}:${model}`,
    supportsImage: provider === 'gemini'
      || (provider === 'groq' && VISION_GROQ_MODELS.has(model))
      || (provider === 'openai' && VISION_OPENAI_PATTERN.test(model))
  };
}

export function parseModelOrderText(rawText) {
  const seen = new Set();
  const list = [];
  for (const rawItem of String(rawText || '').split(/[\n,]+/)) {
    const item = rawItem.trim();
    const sep = item.indexOf(':');
    if (sep < 1) continue;
    const provider = item.slice(0, sep).trim().toLowerCase();
    const model = item.slice(sep + 1).trim();
    if (!['groq', 'gemini', 'openai'].includes(provider) || !model) continue;
    const id = `${provider}:${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    list.push(decorateCandidate(provider, model));
  }
  return list;
}

export function buildAutoModelCandidates({ groqKey, geminiKey, openaiKey }) {
  const candidates = [];
  if (groqKey) {
    for (const model of GROQ_AUTO_MODELS) candidates.push(decorateCandidate('groq', model));
  }
  if (geminiKey) {
    for (const model of GEMINI_AUTO_MODELS) candidates.push(decorateCandidate('gemini', model));
  }
  if (openaiKey) {
    for (const model of OPENAI_AUTO_MODELS) candidates.push(decorateCandidate('openai', model));
  }
  if (groqKey) {
    for (const model of GROQ_LOW_PRIORITY) candidates.push(decorateCandidate('groq', model));
  }
  return candidates;
}

export function createAiConfigModel({ stateDir = defaultStateDir, allowEnvFallback = false } = {}) {
  const configFile = path.join(stateDir, 'ai-config.json');

  function loadConfig() {
    const saved = readSecureJson(configFile, null);
    if (!saved || typeof saved !== 'object') {
      return {
        groqApiKey: '',
        geminiApiKey: '',
        openaiApiKey: '',
        modelMode: 'auto',
        customModelOrder: '',
        botAdminIds: ''
      };
    }
    return {
      groqApiKey: String(saved.groqApiKey || '').trim(),
      geminiApiKey: String(saved.geminiApiKey || '').trim(),
      openaiApiKey: String(saved.openaiApiKey || '').trim(),
      modelMode: saved.modelMode === 'custom' ? 'custom' : 'auto',
      customModelOrder: String(saved.customModelOrder || '').trim(),
      botAdminIds: String(saved.botAdminIds || '').trim()
    };
  }

  let data = loadConfig();

  function save() {
    fs.mkdirSync(stateDir, { recursive: true });
    writeSecureJson(configFile, data);
  }

  function getResolvedKeys() {
    const usable = value => (value && !value.startsWith('isi_api_key_') ? value : '');
    const groqKey = usable(data.groqApiKey) || (allowEnvFallback ? usable(GROQ_API_KEY) : '');
    const geminiKey = usable(data.geminiApiKey) || (allowEnvFallback ? usable(GEMINI_API_KEY) : '');
    const openaiKey = usable(data.openaiApiKey) || (allowEnvFallback ? usable(OPENAI_API_KEY) : '');
    return { groqKey, geminiKey, openaiKey };
  }

  function getProviderApiKey(provider) {
    const { groqKey, geminiKey, openaiKey } = getResolvedKeys();
    if (provider === 'groq') return groqKey;
    if (provider === 'gemini') return geminiKey;
    if (provider === 'openai') return openaiKey;
    return '';
  }

  function getProviderBaseUrl(provider) {
    if (provider === 'groq') return GROQ_BASE_URL;
    if (provider === 'openai') return OPENAI_BASE_URL;
    return '';
  }

  function getModelCandidates() {
    const keys = getResolvedKeys();
    if (data.modelMode === 'custom' && data.customModelOrder) {
      const parsed = parseModelOrderText(data.customModelOrder);
      if (parsed.length) return parsed;
    }
    const auto = buildAutoModelCandidates(keys);
    if (auto.length) return auto;
    return allowEnvFallback ? AI_MODEL_CANDIDATES : [];
  }

  function hasAnyApiKey() {
    const { groqKey, geminiKey, openaiKey } = getResolvedKeys();
    return Boolean(groqKey || geminiKey || openaiKey);
  }

  function getBotAdminIds() {
    const raw = data.botAdminIds || (allowEnvFallback ? String(process.env.BOT_ADMIN_IDS || '') : '');
    return raw.split(',').map(value => value.trim()).filter(Boolean);
  }

  function getPublicSettings() {
    const resolved = getResolvedKeys();
    const candidates = getModelCandidates();
    return {
      modelMode: data.modelMode,
      customModelOrder: data.customModelOrder,
      botAdminIds: data.botAdminIds,
      hasOwnGroqKey: Boolean(data.groqApiKey),
      hasOwnGeminiKey: Boolean(data.geminiApiKey),
      hasOwnOpenAiKey: Boolean(data.openaiApiKey),
      groqKeyMasked: maskApiKey(data.groqApiKey),
      geminiKeyMasked: maskApiKey(data.geminiApiKey),
      openaiKeyMasked: maskApiKey(data.openaiApiKey),
      usingEnvFallback: {
        groq: !data.groqApiKey && Boolean(resolved.groqKey),
        gemini: !data.geminiApiKey && Boolean(resolved.geminiKey),
        openai: !data.openaiApiKey && Boolean(resolved.openaiKey)
      },
      hasUsableKey: hasAnyApiKey(),
      requiresOwnKey: !allowEnvFallback,
      activeModels: candidates.map(c => ({ id: c.id, provider: c.provider, model: c.model, supportsImage: c.supportsImage }))
    };
  }

  function updateSettings(input = {}) {
    if (input.clearGroqKey === true) data.groqApiKey = '';
    else if (typeof input.groqApiKey === 'string' && input.groqApiKey.trim()) {
      const val = input.groqApiKey.trim();
      if (val.length > 300) throw new Error('Groq API key terlalu panjang.');
      data.groqApiKey = val;
    }

    if (input.clearGeminiKey === true) data.geminiApiKey = '';
    else if (typeof input.geminiApiKey === 'string' && input.geminiApiKey.trim()) {
      const val = input.geminiApiKey.trim();
      if (val.length > 300) throw new Error('Gemini API key terlalu panjang.');
      data.geminiApiKey = val;
    }

    if (input.clearOpenAiKey === true) data.openaiApiKey = '';
    else if (typeof input.openaiApiKey === 'string' && input.openaiApiKey.trim()) {
      const val = input.openaiApiKey.trim();
      if (val.length > 300) throw new Error('OpenAI API key terlalu panjang.');
      data.openaiApiKey = val;
    }

    if (input.modelMode !== undefined) {
      data.modelMode = input.modelMode === 'custom' ? 'custom' : 'auto';
    }

    if (typeof input.customModelOrder === 'string') {
      const raw = input.customModelOrder.trim();
      if (data.modelMode === 'custom' && raw && parseModelOrderText(raw).length === 0) {
        throw new Error('Urutan model custom tidak valid. Gunakan format provider:model, misalnya groq:openai/gpt-oss-120b.');
      }
      data.customModelOrder = raw.slice(0, 2000);
    }

    if (typeof input.botAdminIds === 'string') {
      data.botAdminIds = input.botAdminIds.trim().slice(0, 1000);
    }

    save();
    return getPublicSettings();
  }

  return {
    getProviderApiKey,
    getProviderBaseUrl,
    getModelCandidates,
    hasAnyApiKey,
    getBotAdminIds,
    getPublicSettings,
    updateSettings
  };
}

export const defaultAiConfigModel = createAiConfigModel({ stateDir: defaultStateDir, allowEnvFallback: true });
