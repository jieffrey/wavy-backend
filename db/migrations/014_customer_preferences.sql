-- Wavy — preferensi pelanggan (halaman Pengaturan di wavy-next /settings).
-- Notifikasi: WhatsApp & email, masing-masing untuk pesanan dan pengingat event (default menyala).
--   WhatsApp pesanan juga tetap butuh persetujuan "Ya" di checkout (orders.wa_consent); keduanya harus menyala.
-- Tampilan: tema, bahasa, sidebar dasbor — disimpan di akun supaya ikut ke perangkat lain.
--   pref_locale NULL = belum pernah memilih (situs memakai bahasa dari URL).
-- Nomor 013 dipakai feat/order-fees-payment-channel (sudah tercatat di Neon), jadi file ini 014.
-- File ini tidak diedit setelah di-merge; perubahan = 015_...

ALTER TABLE customers
  ADD COLUMN notify_wa_orders       boolean NOT NULL DEFAULT true,
  ADD COLUMN notify_wa_reminders    boolean NOT NULL DEFAULT true,
  ADD COLUMN notify_email_orders    boolean NOT NULL DEFAULT true,
  ADD COLUMN notify_email_reminders boolean NOT NULL DEFAULT true,
  ADD COLUMN pref_theme   text NOT NULL DEFAULT 'system' CHECK (pref_theme IN ('light', 'dark', 'system')),
  ADD COLUMN pref_locale  text CHECK (pref_locale IS NULL OR pref_locale IN ('id', 'en')),
  ADD COLUMN pref_sidebar text NOT NULL DEFAULT 'panel' CHECK (pref_sidebar IN ('panel', 'rail'));
