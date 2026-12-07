-- Instruksi bayar transaksi Midtrans terakhir (orders.payment_ref) supaya halaman bayar Wavy bisa dibuka ulang
-- (refresh / kembali) tanpa membuat transaksi baru.
--   Core API (qris, bca_va, gopay): {kind:"core", channel, transaction_id, qr_string, qr_url, deeplink_url, va_number, bank, expiry_time}
--   Snap (kartu, kanal lain, atau akun tanpa akses Core API): {kind:"snap", channel, token, redirect_url}
-- Hanya data yang memang ditampilkan ke pembeli; tidak ada server key / data kartu.
ALTER TABLE orders ADD COLUMN payment_details jsonb;
