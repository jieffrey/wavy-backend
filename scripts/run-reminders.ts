// Jalankan satu putaran pengingat H-1 secara manual (atau dari cron bila REMINDER_JOB=off di server API).
//   bun scripts/run-reminders.ts
// Memakai DATABASE_URL dari .env. Aman diulang: pengingat yang sudah terkirim tidak dikirim lagi.
import { sql } from "../src/db/client";
import { runEventReminders } from "../src/modules/notification/reminder.service";

const res = await runEventReminders();
console.log(`[reminder] terkirim ${res.sent}, gagal ${res.failed}, dilewati ${res.skipped}`);
await sql.end();
