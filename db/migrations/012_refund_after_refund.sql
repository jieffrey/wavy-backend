-- Alasan refund baru 'after_refund': settlement Midtrans masuk untuk order yang sudah di-refund (status refunded).
-- Tidak ada kolom baru; hanya CHECK payment_refunds.reason yang diperluas (nilai baru ditolak CHECK lama).
-- File ini tidak diedit setelah di-merge; perubahan = 013_...

ALTER TABLE payment_refunds
  DROP CONSTRAINT payment_refunds_reason_check,
  ADD CONSTRAINT payment_refunds_reason_check
    CHECK (reason IN ('quota', 'seats', 'cancelled', 'rejected', 'duplicate', 'after_refund'));
