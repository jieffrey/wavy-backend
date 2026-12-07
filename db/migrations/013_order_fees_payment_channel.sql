-- Biaya pembeli di luar harga tiket + kanal bayar pilihan customer.
--   total_price      tetap = harga tiket x jumlah (pendapatan tiket EO, dasar laporan & refund tiket)
--   platform_fee     biaya platform Wavy (PLATFORM_FEE_PERCENT dari total_price), tidak dapat dikembalikan
--   protection_fee   Paket Proteksi Wavy (PROTECTION_FEE_PER_TICKET x jumlah) bila dipilih, tidak dapat dikembalikan
--   payment_channel  kanal Midtrans Snap yang dipilih di checkout (enabled_payments); NULL = semua kanal
-- Yang ditagih ke customer (gross_amount Midtrans) = total_price + platform_fee + protection_fee.
-- Order lama: kedua biaya 0, kanal NULL (perilaku sama seperti sebelumnya).
-- File ini tidak diedit setelah di-merge; perubahan = 014_...

ALTER TABLE orders
  ADD COLUMN platform_fee    numeric(14, 2) NOT NULL DEFAULT 0 CHECK (platform_fee >= 0),
  ADD COLUMN protection_fee  numeric(14, 2) NOT NULL DEFAULT 0 CHECK (protection_fee >= 0),
  ADD COLUMN payment_channel text CHECK (payment_channel IS NULL OR payment_channel ~ '^[a-z_]{2,30}$');
