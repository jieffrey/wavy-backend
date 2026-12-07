import { sql } from "../../db/client";
import { normalizeWaNumber, WA_NUMBER } from "../../utils/buyer-data";
import { sendLoggedEmail } from "./email.service";
import { eventReminderEmail, eventReminderWhatsApp, type ReminderData } from "./email.templates";
import { whatsapp } from "./whatsapp.provider";
import { effectiveWaReminders } from "../../utils/notify-prefs";

// Pengingat H-1: untuk setiap event yang mulai dalam 24 jam ke depan, kirim WA dan/atau email ke pemilik tiket aktif
// (order lunas, tiket belum dipindai; pemilik = tickets.owner_id, jadi tiket yang ditransfer ikut penerima baru).
// Saluran mengikuti Pengaturan customer: notify_wa_reminders / notify_email_reminders (migration 014).
// WA belum pernah diubah customer = nyala hanya bila pernah setuju WA di checkout (migration 016, utils/notify-prefs.ts).
//
// Idempotensi (migration 015, event_reminders): sebelum mengirim, job mengklaim baris (event, customer, saluran).
//   - baris belum ada            -> dibuat 'sending', lalu dikirim
//   - 'failed' & attempts < 3    -> diklaim ulang (attempts + 1), dicoba lagi
//   - 'sent' / 'sending' / habis -> dilewati
// Klaim memakai INSERT ... ON CONFLICT, jadi dua job yang jalan bersamaan tidak bisa mengirim dobel.

export type ReminderChannel = "whatsapp" | "email";
export type ReminderRunResult = { sent: number; failed: number; skipped: number };

const webUrl = () => (process.env.WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500) || "unknown error";
const MAX_ATTEMPTS = 3;
const WINDOW_HOURS = 24;

type Recipient = {
  event_id: number;
  customer_id: number;
  event_title: string;
  event_date: Date;
  venue: string;
  name: string;
  email: string;
  phone: string;
  tickets: number;
  notify_wa_reminders: boolean;
  notify_email_reminders: boolean;
};

async function recipients(now: Date): Promise<Recipient[]> {
  const until = new Date(now.getTime() + WINDOW_HOURS * 3600_000);
  return sql<Recipient[]>`
    SELECT e.id AS event_id, c.id AS customer_id, e.title AS event_title, e.date AS event_date, COALESCE(e.venue, '') AS venue,
           COALESCE(NULLIF(c.name, ''), '') AS name, c.email,
           -- nomor WA: dari profil; kosong -> nomor pemesan order terbaru customer ini untuk event ini
           COALESCE(NULLIF(c.phone, ''), (
             SELECT o2.phone FROM orders o2
             WHERE o2.customer_id = c.id AND o2.event_id = e.id AND o2.phone <> ''
             ORDER BY o2.created_at DESC LIMIT 1
           ), '') AS phone,
           count(t.id)::int AS tickets, ${effectiveWaReminders("c")} AS notify_wa_reminders, c.notify_email_reminders
    FROM tickets t
    JOIN orders o ON o.id = t.order_id AND o.status = 'paid'
    JOIN events e ON e.id = o.event_id
    JOIN customers c ON c.id = t.owner_id
    WHERE t.is_scanned = false
      AND e.status <> 'draft'
      AND e.date > ${now} AND e.date <= ${until}
      AND (${effectiveWaReminders("c")} OR c.notify_email_reminders)
    GROUP BY e.id, c.id
    ORDER BY e.date, e.id, c.id
  `;
}

/** true = baris diklaim untuk dikirim sekarang oleh pemanggil ini. */
async function claim(eventId: number, customerId: number, channel: ReminderChannel): Promise<boolean> {
  const rows = await sql`
    INSERT INTO event_reminders (event_id, customer_id, channel, status)
    VALUES (${eventId}, ${customerId}, ${channel}, 'sending')
    ON CONFLICT (event_id, customer_id, channel) DO UPDATE
      SET status = 'sending', attempts = event_reminders.attempts + 1, error = '', updated_at = now()
      WHERE event_reminders.status = 'failed' AND event_reminders.attempts < ${MAX_ATTEMPTS}
    RETURNING id
  `;
  return rows.length > 0;
}

async function settle(eventId: number, customerId: number, channel: ReminderChannel, error: string | null) {
  await sql`
    UPDATE event_reminders SET status = ${error === null ? "sent" : "failed"}, error = ${(error ?? "").slice(0, 500)}, updated_at = now()
    WHERE event_id = ${eventId} AND customer_id = ${customerId} AND channel = ${channel}
  `;
}

async function sendEmail(r: Recipient, data: ReminderData): Promise<string | null> {
  const log = await sendLoggedEmail({
    to: r.email,
    content: eventReminderEmail(data, `${webUrl()}/tickets`),
    template: "event_reminder",
    customerId: r.customer_id,
    eventId: r.event_id,
  });
  return log.status === "failed" ? log.error : null;
}

async function sendWhatsApp(r: Recipient, data: ReminderData): Promise<string | null> {
  const to = normalizeWaNumber(r.phone);
  const message = eventReminderWhatsApp(data, `${webUrl()}/tickets`);
  const provider = whatsapp.provider();
  const res = WA_NUMBER.test(to)
    ? await provider.sendWhatsApp(to, message).catch((e: unknown) => ({ ok: false as const, error: errText(e) }))
    : { ok: false as const, error: "invalid WhatsApp number" };
  const error = res.ok ? null : res.error || "unknown error";
  await sql`
    INSERT INTO whatsapp_logs (order_id, customer_id, event_id, to_number, template, message, provider, status, error, provider_ref)
    VALUES (NULL, ${r.customer_id}, ${r.event_id}, ${(to || "-").slice(0, 30)}, 'event_reminder', ${message}, ${provider.name},
            ${error === null ? "sent" : "failed"}, ${(error ?? "").slice(0, 500)}, ${res.ok ? (res.ref ?? null) : null})
  `;
  return error;
}

/** Satu putaran job pengingat. Tidak melempar untuk kegagalan kirim per penerima (dicatat di event_reminders). */
export async function runEventReminders(now = new Date()): Promise<ReminderRunResult> {
  const result: ReminderRunResult = { sent: 0, failed: 0, skipped: 0 };
  for (const r of await recipients(now)) {
    const data: ReminderData = { name: r.name, event_title: r.event_title, event_date: r.event_date, venue: r.venue, tickets: r.tickets };
    const channels: [ReminderChannel, boolean, () => Promise<string | null>][] = [
      ["whatsapp", r.notify_wa_reminders, () => sendWhatsApp(r, data)],
      ["email", r.notify_email_reminders, () => sendEmail(r, data)],
    ];
    for (const [channel, enabled, send] of channels) {
      if (!enabled) continue;
      if (!(await claim(r.event_id, r.customer_id, channel))) {
        result.skipped++;
        continue;
      }
      let error: string | null;
      try {
        error = await send();
      } catch (e) {
        error = errText(e);
      }
      await settle(r.event_id, r.customer_id, channel, error);
      if (error === null) result.sent++;
      else {
        result.failed++;
        console.error(`[reminder] ${channel} event ${r.event_id} customer ${r.customer_id} gagal: ${error}`);
      }
    }
  }
  return result;
}
