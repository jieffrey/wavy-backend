-- Refund manual dipisah dari orders: satu baris per PEMBAYARAN Midtrans yang tidak bisa menerbitkan tiket.
--   - satu order bisa punya lebih dari satu (mis. Snap terbayar dua kali; pembayaran kedua = 'duplicate')
--   - payment_ref (order_id Midtrans percobaan itu) UNIQUE: notifikasi Midtrans berulang tidak membuat flag dobel
--   - internal_note hanya untuk admin/EO (tidak pernah dikirim ke API customer);
--     customer_message opsional dan tampil di halaman order customer
-- Data flag dari 010 dipindahkan ke sini, lalu kolom refund_* di orders dihapus (010 belum dipakai kode di main).
-- File ini tidak diedit setelah di-merge; perubahan = 012_...

CREATE TABLE payment_refunds (
  id                   bigserial PRIMARY KEY,
  order_id             bigint NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  reason               text NOT NULL
    CONSTRAINT payment_refunds_reason_check CHECK (reason IN ('quota', 'seats', 'cancelled', 'rejected', 'duplicate')),
  payment_ref          text NOT NULL CONSTRAINT payment_refunds_payment_ref_key UNIQUE, -- order_id Midtrans
  transaction_id       text,                                                         -- transaction_id Midtrans
  payment_type         text,
  amount               numeric(14, 2) NOT NULL CHECK (amount >= 0),
  created_at           timestamptz NOT NULL DEFAULT now(),
  handled_at           timestamptz,
  handled_by           bigint REFERENCES admins (id) ON DELETE SET NULL,
  handled_by_organizer bigint REFERENCES organizers (id) ON DELETE SET NULL,
  internal_note        text NOT NULL DEFAULT '' CHECK (char_length(internal_note) <= 500),
  customer_message     text NOT NULL DEFAULT '' CHECK (char_length(customer_message) <= 500),
  CONSTRAINT payment_refunds_handled_note CHECK (handled_at IS NULL OR internal_note <> '')
);

CREATE INDEX idx_payment_refunds_order ON payment_refunds (order_id);
-- dashboard: daftar yang belum ditangani
CREATE INDEX idx_payment_refunds_open ON payment_refunds (created_at) WHERE handled_at IS NULL;

INSERT INTO payment_refunds (order_id, reason, payment_ref, payment_type, amount, created_at,
                             handled_at, handled_by, handled_by_organizer, internal_note)
SELECT id, refund_reason, COALESCE(payment_ref, 'legacy-' || id), payment_type, total_price, refund_required_at,
       refund_handled_at, refund_handled_by, refund_handled_by_organizer,
       CASE WHEN refund_handled_at IS NOT NULL AND refund_note = '' THEN '-' ELSE refund_note END
FROM orders WHERE refund_required_at IS NOT NULL;

ALTER TABLE orders
  DROP CONSTRAINT orders_refund_required_reason,
  DROP CONSTRAINT orders_refund_handled_after_required,
  DROP CONSTRAINT orders_refund_not_paid,
  DROP COLUMN refund_required_at,
  DROP COLUMN refund_reason,
  DROP COLUMN refund_handled_at,
  DROP COLUMN refund_handled_by,
  DROP COLUMN refund_handled_by_organizer,
  DROP COLUMN refund_note;
