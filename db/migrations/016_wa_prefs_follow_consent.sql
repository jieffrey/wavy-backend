-- Wavy — default "WhatsApp pesanan" & "WhatsApp pengingat" mengikuti persetujuan WA di checkout.
--   notify_wa_orders / notify_wa_reminders sekarang NULL = customer belum pernah mengubah toggle-nya.
--   Nilai efektif (src/utils/notify-prefs.ts):
--     NULL  -> nyala bila customer pernah memilih "Ya" (orders.wa_consent) di checkout mana pun, selain itu mati
--     true/false -> pilihan customer sendiri di Pengaturan
--   014 memberi DEFAULT true, jadi true yang sudah tersimpan tidak bisa dibedakan dari "belum pernah diubah":
--   semua true dikembalikan ke NULL (ikut aturan di atas). false pasti pilihan customer, dipertahankan.
--   Email pesanan & pengingat tidak berubah (tetap NOT NULL DEFAULT true).
-- File ini tidak diedit setelah di-merge; perubahan = 017_...

ALTER TABLE customers
  ALTER COLUMN notify_wa_orders    DROP NOT NULL,
  ALTER COLUMN notify_wa_orders    DROP DEFAULT,
  ALTER COLUMN notify_wa_reminders DROP NOT NULL,
  ALTER COLUMN notify_wa_reminders DROP DEFAULT;

UPDATE customers SET notify_wa_orders = NULL WHERE notify_wa_orders;
UPDATE customers SET notify_wa_reminders = NULL WHERE notify_wa_reminders;
