// Scheduler membuat satu cron job per jam reminder aktif per pengguna.
import cron from 'node-cron';
import { defaultReminderModel } from '../models/reminderModel.js';
import { createPrayerReminderTask } from './prayerReminderService.js';

export function createReminderScheduler(tenant = {}) {
  const reminderModel = tenant.reminderModel || defaultReminderModel;
  let jobs = new Map();

  function syncReminderSchedules(client, getIsReady) {
    const timezone = reminderModel.getPrayerReminderSettings().timezone;
    for (const oldJob of jobs.values()) oldJob.stop();
    jobs = new Map();

    for (const reminder of reminderModel.getReminders()) {
      if (!reminder.enabled) continue;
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
    console.log(`[${tenant.userId || 'admin'}] Jadwal reminder aktif: ${jobs.size}. Zona waktu: ${timezone}.`);
  }

  function stopReminderSchedules() {
    for (const task of jobs.values()) task.stop();
    jobs.clear();
  }

  return { syncReminderSchedules, stopReminderSchedules };
}

const defaultScheduler = createReminderScheduler();
export const syncReminderSchedules = (client, getIsReady) => defaultScheduler.syncReminderSchedules(client, getIsReady);
export const stopReminderSchedules = () => defaultScheduler.stopReminderSchedules();
