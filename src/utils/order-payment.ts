import type { TransactionSql } from "postgres";
import { newTicketCode, signQr } from "./ticket-signing";

type PayableOrder = {
  id: number;
  event_id: number;
  ticket_category_id: number;
  customer_id: number;
  quantity: number;
};

// Satu-satunya jalur order pending_payment -> paid (PRD §4): dipakai approve manual (admin/EO)
// dan pelunasan Midtrans. Pemanggil WAJIB sudah mengunci baris order (FOR UPDATE)
// di transaksi `tx` dan memastikan status masih pending_payment.
// Tiap tiket mendapat kode 12 karakter (Input kode) dan QR bertanda tangan Ed25519 (utils/ticket-signing.ts).
export async function markOrderPaid(
  tx: TransactionSql<any>,
  order: PayableOrder,
  payment?: { ref: string; type: string | null }
) {
  if (payment) {
    await tx`UPDATE orders SET status = 'paid', paid_at = now(), payment_ref = ${payment.ref}, payment_type = ${payment.type}
             WHERE id = ${order.id}`;
  } else {
    await tx`UPDATE orders SET status = 'paid', paid_at = now() WHERE id = ${order.id}`;
  }
  await tx`UPDATE ticket_categories SET sold = sold + ${order.quantity} WHERE id = ${order.ticket_category_id}`;
  for (let i = 0; i < order.quantity; i++) {
    const code = newTicketCode();
    await tx`INSERT INTO tickets (order_id, code, qr_code, owner_id)
             VALUES (${order.id}, ${code}, ${signQr(code, order.event_id)}, ${order.customer_id})`;
  }
}
