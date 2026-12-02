-- Jalur pelunasan order: Midtrans (webhook / cek status), verifikasi manual EO/admin, atau mode simulasi
-- (PAYMENT_MODE=simulation, demo tanpa simulator sandbox). Semua lewat markOrderPaid (src/utils/order-payment.ts).
-- File ini tidak diedit setelah di-merge; perubahan = 004_...

ALTER TABLE orders
  ADD COLUMN payment_method text
    CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('midtrans', 'manual', 'simulation'));

-- data lama: order lunas dengan payment_ref = Midtrans, selain itu approve manual
UPDATE orders SET payment_method = CASE WHEN payment_ref IS NOT NULL THEN 'midtrans' ELSE 'manual' END
WHERE status IN ('paid', 'refunded') AND paid_at IS NOT NULL;

