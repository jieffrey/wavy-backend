-- Pembayaran Midtrans yang masuk SETELAH order tidak lagi pending (expired / batal / ditolak).
--   - order expired: kalau kuota (dan kursi, untuk kategori seat) masih tersedia, order diambil ulang dan dilunasi
--     lewat markOrderPaid seperti biasa (tidak butuh kolom baru).
--   - selain itu uang sudah masuk tapi tiket tidak bisa diterbitkan: order ditandai "perlu refund" dan tampil di
--     dashboard admin/EO untuk ditangani manual (refund di luar sistem, lalu ditandai selesai dengan catatan).
--   Status order tidak berubah (tetap expired/cancelled/rejected); kuota & kursi tidak tersentuh.
-- File ini tidak diedit setelah di-merge; perubahan = 011_...

ALTER TABLE orders
  ADD COLUMN refund_required_at          timestamptz,
  ADD COLUMN refund_reason               text
    CONSTRAINT orders_refund_reason_check CHECK (refund_reason IN ('quota', 'seats', 'cancelled', 'rejected')),
  ADD COLUMN refund_handled_at           timestamptz,
  ADD COLUMN refund_handled_by           bigint REFERENCES admins (id) ON DELETE SET NULL,
  ADD COLUMN refund_handled_by_organizer bigint REFERENCES organizers (id) ON DELETE SET NULL,
  ADD COLUMN refund_note                 text NOT NULL DEFAULT '' CHECK (char_length(refund_note) <= 500),
  ADD CONSTRAINT orders_refund_required_reason CHECK ((refund_required_at IS NULL) = (refund_reason IS NULL)),
  ADD CONSTRAINT orders_refund_handled_after_required CHECK (refund_handled_at IS NULL OR refund_required_at IS NOT NULL),
  ADD CONSTRAINT orders_refund_not_paid CHECK (refund_required_at IS NULL OR status <> 'pending_payment');

-- dashboard: daftar yang belum ditangani
CREATE INDEX idx_orders_refund_open ON orders (refund_required_at) WHERE refund_required_at IS NOT NULL AND refund_handled_at IS NULL;
