-- Wavy — penonaktifan akun pelanggan (app mobile: Edit Profil -> Hapus Akun -> OTP email -> konfirmasi).
-- Akun TIDAK dihapus: pesanan, tiket & riwayat pembayaran tetap utuh (orders.customer_id ON DELETE RESTRICT).
-- deactivated_at terisi = akun nonaktif: token lama ditolak (401 ACCOUNT_DEACTIVATED) dan
-- email tersebut tidak bisa meminta OTP / masuk lagi.
-- File ini tidak diedit setelah di-merge; perubahan = 024_...

ALTER TABLE customers
  ADD COLUMN deactivated_at timestamptz;
