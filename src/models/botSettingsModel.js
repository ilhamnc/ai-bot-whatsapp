// Pengaturan akun WhatsApp dan grup target disimpan terpisah per pengguna.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TARGET_GROUP, authDir as defaultAuthDir, stateDir as defaultStateDir } from '../config.js';
import { readSecureJson, writeSecureJson } from '../services/encryptionService.js';

const legacyAccountId = 'asisten-grup-ai';
const accountIdPattern = /^[a-zA-Z0-9_-]+$/;
const VALID_DM_MODES = new Set(['off', 'group_members', 'all']);

export function normalizePhoneNumber(raw) {
  let digits = String(raw || '').trim().split('@')[0].split(':')[0].replace(/\D/g, '');
  if (digits.startsWith('08') && digits.length >= 9 && digits.length <= 14) {
    digits = `62${digits.slice(1)}`;
  }
  return digits.length >= 7 && digits.length <= 15 ? digits : '';
}

function normalizeWhitelist(input) {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,;]+/)
      : [];
  const unique = new Set();
  for (const item of items) {
    const clean = normalizePhoneNumber(item);
    if (clean) unique.add(clean);
    if (unique.size >= 200) break;
  }
  return [...unique];
}

function resolveDmMode(group) {
  if (VALID_DM_MODES.has(group?.privateChatMode)) return group.privateChatMode;
  return group?.privateChatEnabled === true ? 'group_members' : 'off';
}

export function createBotSettingsModel({ stateDir = defaultStateDir, authDir = defaultAuthDir, isDefaultAdmin = false } = {}) {
  const settingsFile = path.join(stateDir, 'bot-settings.json');

  function initialSettings() {
    if (isDefaultAdmin) {
      const legacySession = path.join(authDir, `session-${legacyAccountId}`);
      return {
        activeAccountId: legacyAccountId,
        accounts: [{ id: legacyAccountId, phone: '', linked: fs.existsSync(legacySession), lastConnectedAt: null }],
        groupsByAccount: {
          [legacyAccountId]: {
            targetId: TARGET_GROUP,
            locked: false,
            privateChatEnabled: false,
            history: TARGET_GROUP ? [{ id: TARGET_GROUP, name: 'Grup awal', lastSeenAt: null }] : []
          }
        }
      };
    }
    const firstId = `wa_${randomUUID().replace(/-/g, '')}`;
    return {
      activeAccountId: firstId,
      accounts: [{ id: firstId, phone: '', linked: false, lastConnectedAt: null }],
      groupsByAccount: {
        [firstId]: { targetId: '', locked: false, privateChatEnabled: false, history: [] }
      }
    };
  }

  function loadSettings() {
    const fallback = initialSettings();
    const saved = readSecureJson(settingsFile, null);
    if (!saved || !Array.isArray(saved.accounts) || !saved.accounts.length) return fallback;
    const accounts = saved.accounts.filter(account => account && accountIdPattern.test(String(account.id)));
    if (!accounts.length) return fallback;
    const activeAccountId = accounts.some(account => account.id === saved.activeAccountId)
      ? saved.activeAccountId : accounts[0].id;
    return { activeAccountId, accounts, groupsByAccount: saved.groupsByAccount || {} };
  }

  const settings = loadSettings();

  function saveSettings() {
    fs.mkdirSync(stateDir, { recursive: true });
    writeSecureJson(settingsFile, settings);
  }

  function groupSettingsFor(accountId = settings.activeAccountId) {
    if (!settings.groupsByAccount[accountId]) {
      settings.groupsByAccount[accountId] = {
        targetId: '',
        locked: false,
        privateChatEnabled: false,
        privateChatMode: 'off',
        privateChatWhitelist: [],
        history: []
      };
    }
    return settings.groupsByAccount[accountId];
  }

  function getActiveAccountId() { return settings.activeAccountId; }

  function getAccountProfiles() {
    return settings.accounts.map(account => ({ ...account }));
  }

  function addAccountProfile() {
    const account = { id: `wa_${randomUUID().replace(/-/g, '')}`, phone: '', linked: false, lastConnectedAt: null };
    settings.accounts.push(account);
    groupSettingsFor(account.id);
    saveSettings();
    return { ...account };
  }

  function removeAccountProfile(accountId) {
    if (!settings.accounts.some(account => account.id === accountId)) throw new Error('Akun WhatsApp tidak ditemukan.');
    settings.accounts = settings.accounts.filter(account => account.id !== accountId);
    delete settings.groupsByAccount[accountId];
    if (!settings.accounts.length) {
      const replacement = { id: `wa_${randomUUID().replace(/-/g, '')}`, phone: '', linked: false, lastConnectedAt: null };
      settings.accounts.push(replacement);
      groupSettingsFor(replacement.id);
    }
    if (settings.activeAccountId === accountId) settings.activeAccountId = settings.accounts[0].id;
    saveSettings();
    return settings.activeAccountId;
  }

  function activateAccountProfile(accountId) {
    if (!settings.accounts.some(account => account.id === accountId)) throw new Error('Akun WhatsApp tidak ditemukan.');
    settings.activeAccountId = accountId;
    groupSettingsFor(accountId);
    saveSettings();
  }

  function rememberConnectedAccount(accountId, phone) {
    const account = settings.accounts.find(item => item.id === accountId);
    if (!account) return;
    account.phone = String(phone || account.phone || '').replace(/[^0-9]/g, '').slice(0, 20);
    account.linked = true;
    account.lastConnectedAt = new Date().toISOString();
    saveSettings();
  }

  function markAccountUnlinked(accountId) {
    const account = settings.accounts.find(item => item.id === accountId);
    if (!account) return;
    account.linked = false;
    saveSettings();
  }

  function getTargetGroup() {
    return groupSettingsFor().targetId || '';
  }

  function getPrivateChatMode() {
    return resolveDmMode(groupSettingsFor());
  }

  function getPrivateChatWhitelist() {
    return normalizeWhitelist(groupSettingsFor().privateChatWhitelist || []);
  }

  function isPrivateChatEnabled() {
    return getPrivateChatMode() !== 'off';
  }

  function isNumberWhitelisted(candidateIds = []) {
    const whitelist = getPrivateChatWhitelist();
    if (!whitelist.length) return true;
    const allowed = new Set(whitelist);
    return candidateIds.filter(Boolean).some(id => {
      const digits = normalizePhoneNumber(id);
      return Boolean(digits && allowed.has(digits));
    });
  }

  function getGroupSettings() {
    const group = groupSettingsFor();
    const privateChatMode = resolveDmMode(group);
    return {
      targetId: group.targetId || '',
      locked: group.locked === true,
      privateChatEnabled: privateChatMode !== 'off',
      privateChatMode,
      privateChatWhitelist: normalizeWhitelist(group.privateChatWhitelist || []),
      history: [...(group.history || [])].map(item => ({ ...item }))
    };
  }

  function updateGroupName(groupId, groupName) {
    const item = groupSettingsFor().history.find(group => group.id === groupId);
    const name = String(groupName || '').trim().slice(0, 100);
    if (item && name && item.name !== name) {
      item.name = name;
      saveSettings();
    }
  }

  function registerGroupFromCommand(groupId, groupName = '') {
    if (!/^[0-9-]+@g\.us$/.test(String(groupId))) throw new Error('ID grup harus berupa angka dan berakhiran @g.us.');
    const group = groupSettingsFor();
    const previous = (group.history || []).find(item => item.id === groupId);
    const requestedName = String(groupName || '').trim().slice(0, 100);
    const name = requestedName && requestedName !== groupId ? requestedName : previous?.name || groupId;
    const now = new Date().toISOString();
    group.history = (group.history || []).filter(item => item.id !== groupId);
    group.history.unshift({ id: groupId, name, lastSeenAt: now });
    if (!group.locked) group.targetId = groupId;
    const selected = group.history.find(item => item.id === group.targetId);
    group.history = group.history.slice(0, selected && !group.history.slice(0, 50).includes(selected) ? 49 : 50);
    if (selected && !group.history.includes(selected)) group.history.push(selected);
    saveSettings();
    return getGroupSettings();
  }

  function updateGroupSettings(input) {
    const group = groupSettingsFor();
    const targetId = input?.targetId !== undefined ? String(input.targetId || '').trim() : (group.targetId || '');
    const locked = input?.locked !== undefined ? input.locked === true : (group.locked === true);
    let privateChatMode = resolveDmMode(group);
    if (input?.privateChatMode !== undefined) {
      if (!VALID_DM_MODES.has(input.privateChatMode)) {
        throw new Error('Mode private chat tidak valid.');
      }
      privateChatMode = input.privateChatMode;
    } else if (input?.privateChatEnabled !== undefined) {
      privateChatMode = input.privateChatEnabled === true
        ? (privateChatMode === 'all' ? 'all' : 'group_members')
        : 'off';
    }
    const privateChatWhitelist = input?.privateChatWhitelist !== undefined
      ? normalizeWhitelist(input.privateChatWhitelist)
      : normalizeWhitelist(group.privateChatWhitelist || []);
    if (targetId && !(group.history || []).some(item => item.id === targetId)) {
      throw new Error('Pilih grup dari riwayat atau kirim !idgrup di grup tersebut.');
    }
    if (locked && !targetId) throw new Error('Pilih grup sebelum menguncinya.');
    group.targetId = targetId;
    group.locked = locked;
    group.privateChatMode = privateChatMode;
    group.privateChatEnabled = privateChatMode !== 'off';
    group.privateChatWhitelist = privateChatWhitelist;
    saveSettings();
    return getGroupSettings();
  }

  function importGroupSettings(input) {
    if (!input || typeof input !== 'object') throw new Error('Pengaturan grup tidak valid.');
    const group = groupSettingsFor();
    const groupIdPattern = /^[0-9-]+@g\.us$/;
    const incomingHistory = Array.isArray(input.history) ? input.history : [];
    const mergedHistory = new Map();
    for (const item of incomingHistory) {
      const id = String(item?.id || '').trim();
      if (!groupIdPattern.test(id)) continue;
      const name = String(item?.name || id).trim().slice(0, 100) || id;
      const lastSeenAt = typeof item?.lastSeenAt === 'string' ? item.lastSeenAt : null;
      if (!mergedHistory.has(id)) mergedHistory.set(id, { id, name, lastSeenAt });
    }
    for (const existing of group.history || []) {
      if (groupIdPattern.test(existing.id) && !mergedHistory.has(existing.id)) {
        mergedHistory.set(existing.id, { ...existing });
      }
    }
    const targetId = String(input.targetId || '').trim();
    if (targetId && !groupIdPattern.test(targetId)) {
      throw new Error('ID grup target pada file backup tidak valid.');
    }
    if (targetId && !mergedHistory.has(targetId)) {
      mergedHistory.set(targetId, { id: targetId, name: targetId, lastSeenAt: null });
    }
    const locked = input.locked === true && Boolean(targetId);
    const privateChatMode = resolveDmMode(input);
    const privateChatWhitelist = normalizeWhitelist(input.privateChatWhitelist || []);
    let historyList = [...mergedHistory.values()];
    if (historyList.length > 50) {
      const selected = targetId ? historyList.find(item => item.id === targetId) : null;
      historyList = historyList.slice(0, selected ? 49 : 50);
      if (selected && !historyList.includes(selected)) historyList.push(selected);
    }
    group.history = historyList;
    group.targetId = targetId;
    group.locked = locked;
    group.privateChatMode = privateChatMode;
    group.privateChatEnabled = privateChatMode !== 'off';
    group.privateChatWhitelist = privateChatWhitelist;
    saveSettings();
    return getGroupSettings();
  }

  return {
    getActiveAccountId,
    getAccountProfiles,
    addAccountProfile,
    removeAccountProfile,
    activateAccountProfile,
    rememberConnectedAccount,
    markAccountUnlinked,
    getTargetGroup,
    getPrivateChatMode,
    getPrivateChatWhitelist,
    isPrivateChatEnabled,
    isNumberWhitelisted,
    getGroupSettings,
    updateGroupName,
    registerGroupFromCommand,
    updateGroupSettings,
    importGroupSettings
  };
}

export const defaultBotSettingsModel = createBotSettingsModel({
  stateDir: defaultStateDir,
  authDir: defaultAuthDir,
  isDefaultAdmin: true
});

export const getActiveAccountId = () => defaultBotSettingsModel.getActiveAccountId();
export const getAccountProfiles = () => defaultBotSettingsModel.getAccountProfiles();
export const addAccountProfile = () => defaultBotSettingsModel.addAccountProfile();
export const removeAccountProfile = id => defaultBotSettingsModel.removeAccountProfile(id);
export const activateAccountProfile = id => defaultBotSettingsModel.activateAccountProfile(id);
export const rememberConnectedAccount = (id, phone) => defaultBotSettingsModel.rememberConnectedAccount(id, phone);
export const markAccountUnlinked = id => defaultBotSettingsModel.markAccountUnlinked(id);
export const getTargetGroup = () => defaultBotSettingsModel.getTargetGroup();
export const getPrivateChatMode = () => defaultBotSettingsModel.getPrivateChatMode();
export const getPrivateChatWhitelist = () => defaultBotSettingsModel.getPrivateChatWhitelist();
export const isPrivateChatEnabled = () => defaultBotSettingsModel.isPrivateChatEnabled();
export const isNumberWhitelisted = ids => defaultBotSettingsModel.isNumberWhitelisted(ids);
export const getGroupSettings = () => defaultBotSettingsModel.getGroupSettings();
export const updateGroupName = (id, name) => defaultBotSettingsModel.updateGroupName(id, name);
export const registerGroupFromCommand = (id, name) => defaultBotSettingsModel.registerGroupFromCommand(id, name);
export const updateGroupSettings = input => defaultBotSettingsModel.updateGroupSettings(input);
export const importGroupSettings = input => defaultBotSettingsModel.importGroupSettings(input);
