// Scheduler membuat cron job (rutin) dan timer (sekali saja) per reminder aktif tiap pengguna.
import cron from 'node-cron';
import { defaultReminderModel } from '../models/reminderModel.js';
import { createPrayerReminderTask } from './prayerReminderService.js';

const MAX_TIMEOUT_MS = 2_000_000_000; // ~23 hari (batas aman setTimeout 32-bit)
const EXPIRED_GRACE_MS = 5 * 60 * 1000;

export function createReminderScheduler(tenant = {}) {
  const reminderModel = tenant.reminderModel || defaultReminderModel;
  let jobs = new Map();
  let timers = new Map();

  function clearAllTimers() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  function scheduleOneTime(client, getIsReady, reminder) {
    const targetMs = Date.parse(reminder.runAt || '');
    if (!Number.isFinite(targetMs)) return;
    const delayMs = targetMs - Date.now();
    if (delayMs < -EXPIRED_GRACE_MS) {
      // Pengingat sekali saja yang sudah jauh terlewat saat server mati otomatis dibersihkan.
      reminderModel.deleteReminder(reminder.id);
      return;
    }
    const waitMs = Math.max(250, Math.min(delayMs, MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      timers.delete(reminder.id);
      const latest = reminderModel.getReminderById(reminder.id);
      if (!latest || !latest.enabled || !latest.oneTime) return;
      if (Date.parse(latest.runAt || '') - Date.now() > 1000) {
        scheduleOneTime(client, getIsReady, latest);
        return;
      }
      void reminderModel.sendScheduledReminder(client, getIsReady(), reminder.id);
    }, waitMs);
    timer.unref?.();
    timers.set(reminder.id, timer);
  }

  function syncReminderSchedules(client, getIsReady) {
    const timezone = reminderModel.getPrayerReminderSettings().timezone;
    for (const oldJob of jobs.values()) oldJob.stop();
    jobs = new Map();
    clearAllTimers();

    for (const reminder of reminderModel.getReminders()) {
      if (!reminder.enabled) continue;
      if (reminder.oneTime) {
        scheduleOneTime(client, getIsReady, reminder);
        continue;
      }
      const expressions = reminder.cronExpressions || [reminder.cron];
      expressions.forEach((expression, index) => {
        if (!cron.validate(expression)) return;
        const task = cron.schedule(expression, () => {
          void reminderModel.sendScheduledReminder(client, getIsReady(), reminder.id);
        }, { timezone, noOverlap: true });
        jobs.set(`${reminder.id}:${index}`, task);
      });
    }
    if (reminderModel.getPrayerReminderSettings().enabled) {
      jobs.set('prayer-reminders', createPrayerReminderTask(client, getIsReady, tenant));
    }
    console.log(`[${tenant.userId || 'admin'}] Jadwal reminder aktif: ${jobs.size + timers.size} (${timers.size} sekali saja). Zona waktu: ${timezone}.`);
  }

  function stopReminderSchedules() {
    for (const task of jobs.values()) task.stop();
    jobs.clear();
    clearAllTimers();
  }

  return { syncReminderSchedules, stopReminderSchedules };
}

const defaultScheduler = createReminderScheduler();
export const syncReminderSchedules = (client, getIsReady) => defaultScheduler.syncReminderSchedules(client, getIsReady);
export const stopReminderSchedules = () => defaultScheduler.stopReminderSchedules();
