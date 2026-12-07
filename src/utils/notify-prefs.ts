import { sql } from "../db/client";

// Nilai efektif preferensi WhatsApp di Pengaturan (migration 016):
//   kolom NULL (belum pernah diubah customer) -> nyala hanya bila customer pernah memilih "Ya" untuk WA
//   di checkout mana pun (orders.wa_consent); kolom true/false -> pilihan customer sendiri.
// `table` = alias/nama tabel customers di query pemanggil (mis. "c", "cu", "customers").

const waConsentGiven = (table: string) => sql`
  EXISTS (SELECT 1 FROM orders wa_o WHERE wa_o.customer_id = ${sql(`${table}.id`)} AND wa_o.wa_consent = 'Ya')
`;

export const effectiveWaOrders = (table: string) =>
  sql`COALESCE(${sql(`${table}.notify_wa_orders`)}, ${waConsentGiven(table)})`;

export const effectiveWaReminders = (table: string) =>
  sql`COALESCE(${sql(`${table}.notify_wa_reminders`)}, ${waConsentGiven(table)})`;
