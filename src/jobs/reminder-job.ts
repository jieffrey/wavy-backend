import { runEventReminders } from "../modules/notification/reminder.service";

// Job terjadwal pengingat H-1 (lihat reminder.service.ts). Jalan di proses API:
//   - pertama ~60 detik setelah start, lalu tiap REMINDER_INTERVAL_MINUTES (default 60)
//   - REMINDER_JOB=off mematikan job (mis. bila dijalankan lewat cron: bun scripts/run-reminders.ts)
//   - tidak jalan saat NODE_ENV=test
// Aman dijalankan di lebih dari satu instance: pengiriman dikunci per (event, customer, saluran) di event_reminders.

let running = false;

export async function reminderTick(now = new Date()) {
  if (running) return null; // putaran sebelumnya belum selesai
  running = true;
  try {
    const res = await runEventReminders(now);
    if (res.sent || res.failed) console.log(`[reminder] terkirim ${res.sent}, gagal ${res.failed}, dilewati ${res.skipped}`);
    return res;
  } catch (e) {
    console.error("[reminder] job gagal:", e instanceof Error ? e.message : e);
    return null;
  } finally {
    running = false;
  }
}

export function startReminderJob() {
  if (process.env.NODE_ENV === "test" || process.env.REMINDER_JOB === "off") return null;
  const minutes = Math.max(1, Number(process.env.REMINDER_INTERVAL_MINUTES) || 60);
  console.log(`[reminder] job pengingat H-1 aktif, tiap ${minutes} menit`);
  const first = setTimeout(() => void reminderTick(), 60_000);
  const timer = setInterval(() => void reminderTick(), minutes * 60_000);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
