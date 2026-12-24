// Layanan deteksi sebutan (mention), pembersihan teks panggilan, dan ekstraksi pesan kutipan.
import fs from 'node:fs';
import path from 'node:path';
import { stateDir as defaultStateDir } from '../config.js';
import { readSecureJson, writeSecureJson } from './encryptionService.js';

const ROBUST_BOT_NAME_MENTION = /@~?(?:AiBot|ibot|bot)(?=$|[\s\p{P}\p{S}\p{Cf}])/iu;
const BOT_NAME_ONLY = /^@?~?(?:aibot|ibot|bot)[!?.]*$/i;
const BOT_SELF_REFERENCE = /\b(?:aibot|ibot|bot[-\s]*nya)\b/i;
const BOT_WORD_REFERENCE = /\b(?:aibot|ibot|bot)\b/i;
const NATURAL_BOT_PREFIX = /^(?:@~?(?:aibot|ibot|bot)|aibot|ibot|bot)\s*[,:\s]\s*/i;
const NATURAL_BOT_SUFFIX = /[\s,.:;!?]+(?:aibot|ibot|bot)\s*[?!.,]*$/i;
const BOT_REFERENCE_QUESTION = /\b(?:aibot|ibot|bot)(?:[-\s]*nya)?\b(?=[^.!?\n]{0,100}(?:\?|\bkah\b|\bkok\b|\bkenapa\b|\bgimana\b|\bapa\b))/i;
const NATURAL_BOT_VOCATIVE = /\b(?:halo|hai|pagi|siang|sore|malam|tolong|menurut|tanya|ke)\s+(?:aibot|ibot|bot)\b/i;

export function createMentionStore({ stateDir = defaultStateDir } = {}) {
  const mentionFile = path.join(stateDir, 'bot-mention-ids.json');
  let botMentionIds = readSecureJson(mentionFile, []);
  if (!Array.isArray(botMentionIds)) botMentionIds = [];

  function registeredMentionIds() {
    return botMentionIds.filter(id => typeof id === 'string');
  }

  function saveBotMentionId(id) {
    const ids = [...new Set([...registeredMentionIds(), id])];
    fs.mkdirSync(stateDir, { recursive: true });
    writeSecureJson(mentionFile, ids);
    botMentionIds = ids;
  }

  return { registeredMentionIds, saveBotMentionId };
}

export const defaultMentionStore = createMentionStore({ stateDir: defaultStateDir });

export function normalizeMentionId(id) {
  if (typeof id === 'string') return id.toLowerCase();
  return String(id?._serialized || id?.id?._serialized || id?.id || '').toLowerCase();
}

export function normalizeMentionText(text) {
  return String(text || '').normalize('NFKC')
    .replace(/[\u200B-\u200F\uFEFF\u2060\uFE0E\uFE0F]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
}

export function registeredMentionIds() {
  return defaultMentionStore.registeredMentionIds();
}

export function saveBotMentionId(id) {
  return defaultMentionStore.saveBotMentionId(id);
}

export function hasBotNameMention(text) {
  const normalized = normalizeMentionText(text);
  if (!normalized) return false;
  return BOT_NAME_ONLY.test(normalized)
    || ROBUST_BOT_NAME_MENTION.test(normalized)
    || BOT_SELF_REFERENCE.test(normalized)
    || BOT_WORD_REFERENCE.test(normalized)
    || NATURAL_BOT_PREFIX.test(normalized)
    || NATURAL_BOT_SUFFIX.test(normalized)
    || BOT_REFERENCE_QUESTION.test(normalized)
    || NATURAL_BOT_VOCATIVE.test(normalized);
}

export function hasOwnPhoneNumberMention(text, client, extraIds = []) {
  const ownNumbers = new Set();
  const ownUser = String(client?.info?.wid?.user || '');
  if (/^\d{5,}$/.test(ownUser)) ownNumbers.add(ownUser);
  for (const id of [client?.info?.wid?._serialized, ...extraIds]) {
    const match = String(id || '').toLowerCase().match(/^(\d+)(?::\d+)?@(c\.us|s\.whatsapp\.net|lid)$/);
    if (match) ownNumbers.add(match[1]);
  }
  if (!ownNumbers.size) return false;
  const writtenNumbers = [...normalizeMentionText(text).matchAll(/(?:^|\s)@(\d{5,})(?=$|[\s.,!?;:])/g)]
    .map(match => match[1]);
  return writtenNumbers.some(number => ownNumbers.has(number));
}

export async function isCalledWithMention(msg, text, client, mentionStore = defaultMentionStore) {
  if (hasBotNameMention(text)) return true;
  const mentions = (Array.isArray(msg.mentionedIds) ? msg.mentionedIds : [])
    .map(normalizeMentionId).filter(Boolean);
  if (mentions.length === 0) return false;
  const extraIds = (process.env.BOT_MENTION_IDS || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const savedIds = [...extraIds, ...mentionStore.registeredMentionIds()];
  if (typeof client?.isOwnMention === 'function' && await client.isOwnMention(msg.mentionedIds, savedIds)) {
    return true;
  }
  return hasOwnPhoneNumberMention(text, client, savedIds);
}

export function removeBotTag(text) {
  return String(text || '')
    .replace(NATURAL_BOT_PREFIX, ' ')
    .replace(/@~?(?:AiBot|ibot|bot)(?:\s*🤖)?/ig, ' ')
    .replace(/@\d{5,}(?=\s|$)/g, ' ')
    .replace(NATURAL_BOT_SUFFIX, '')
    .replace(/\s+([?!.,])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractQuestionText(body) {
  const raw = String(body || '').trim();
  if (/^!ai(?:\s|$)/i.test(raw)) {
    return raw.slice(3).trim();
  }
  let cleaned = removeBotTag(raw)
    .replace(/^@?\d+@(lid|c\.us)\s*/i, '')
    .replace(/^@\d+\s*/i, '')
    .trim();
  if (cleaned === '?' || cleaned === '??' || cleaned === '???') {
    return '';
  }
  return cleaned;
}

export async function getQuotedMessageDetails(msg) {
  if (!msg?.hasQuotedMsg && !msg?._data?.quotedMsg) return null;
  let body = '';
  let fromMe = false;
  let participant = msg.quotedParticipant || msg?._data?.quotedMsg?.participant || '';

  try {
    if (msg.id?.$1 && !msg.id._serialized) msg.id._serialized = msg.id.$1;
    if (typeof msg.getQuotedMessage === 'function') {
      const quoted = await msg.getQuotedMessage();
      if (quoted) {
        body = String(quoted.body || quoted.caption || '').trim();
        fromMe = quoted.fromMe === true;
        if (quoted.participant) participant = quoted.participant;
      }
    }
  } catch (error) {
    console.warn('[BALASAN] Gagal membaca kutipan via getQuotedMessage:', error.message);
  }

  if (!body && msg?._data?.quotedMsg) {
    const quotedData = msg._data.quotedMsg;
    body = String(quotedData.body || quotedData.caption || '').trim();
    fromMe = quotedData.fromMe === true || quotedData.id?.fromMe === true;
    if (quotedData.participant) participant = quotedData.participant;
  }

  if (!body) return null;
  return { body, fromMe, participant };
}
