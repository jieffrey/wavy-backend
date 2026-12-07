import type { TransactionSql } from "postgres";
import { newTicketCode, signQr } from "./ticket-signing";
import { queueOrderWhatsApp } from "../modules/notification/whatsapp.service";
import { queueOrderEmail } from "../modules/notification/email.service";
import { sellOrderSeats } from "../modules/venue/seat.service";

type PayableOrder = {
  id: number;
  event_id: number;
  ticket_category_id: number;
  customer_id: number;
  quantity: number;
};

export type PaymentMethod = "midtrans" | "manual" | "simulation";
export type PaymentInfo = {
  method: PaymentMethod;
  ref?: string | null; // order_id Midtrans percobaan yang lunas
  type?: string | null; // payment_type Midtrans / metode yang dipilih di halaman simulasi
};

// Satu-satunya jalur order pending_payment -> paid (PRD §4): dipakai webhook & cek status Midtrans,
// verifikasi manual EO/admin, dan endpoint simulasi. Pemanggil mengunci baris order (FOR UPDATE)
// di transaksi `tx` dan sudah menjalankan lazy expiry.
// Idempoten: hanya order yang masih pending_payment yang diproses; selain itu tidak ada yang
// diubah dan hasilnya false (notifikasi Midtrans ganda, approve setelah lunas, bayar dua kali).
// Tiap tiket mendapat kode 12 karakter (Input kode) dan QR bertanda tangan Ed25519 (utils/ticket-signing.ts).
export async function markOrderPaid(tx: TransactionSql<any>, order: PayableOrder, payment: PaymentInfo): Promise<boolean> {
  const [updated] = await tx<{ id: number }[]>`
    UPDATE orders
    SET status = 'paid', paid_at = now(), payment_method = ${payment.method},
        payment_ref = COALESCE(${payment.ref ?? null}, payment_ref),
        payment_type = COALESCE(${payment.type ?? null}, payment_type)
    WHERE id = ${order.id} AND status = 'pending_payment'
    RETURNING id
  `;
  if (!updated) return false;

  await tx`UPDATE ticket_categories SET sold = sold + ${order.quantity} WHERE id = ${order.ticket_category_id}`;
  // kategori seat: kursi order jadi sold (melempar bila kursi sudah diambil pihak lain -> seluruh pelunasan batal)
  const seatOf = await sellOrderSeats(tx, order.id);
  // tiket ke-n = pemegang ke-n dari checkout; order lama tanpa data pemegang -> nama pemesan
  const holders = await tx<{ full_name: string; id_number: string }[]>`
    SELECT full_name, id_number FROM order_holders WHERE order_id = ${order.id} ORDER BY position
  `;
  const [buyer] = await tx<{ full_name: string }[]>`SELECT full_name FROM orders WHERE id = ${order.id}`;
  for (let i = 0; i < order.quantity; i++) {
    const code = newTicketCode();
    const holder = holders[i] ?? { full_name: buyer?.full_name.slice(0, 100) ?? "", id_number: "" };
    await tx`INSERT INTO tickets (order_id, code, qr_code, owner_id, holder_name, holder_id_number, seat_id)
             VALUES (${order.id}, ${code}, ${signQr(code, order.event_id)}, ${order.customer_id},
                     ${holder.full_name}, ${holder.id_number}, ${seatOf.get(i + 1) ?? null})`;
  }

  // notifikasi in-app (lonceng) di transaksi yang sama: ikut batal kalau pelunasan gagal
  const [event] = await tx<{ title: string }[]>`SELECT title FROM events WHERE id = ${order.event_id}`;
  const title = event?.title ?? "";
  await tx`
    INSERT INTO notifications (customer_id, title, message)
    VALUES (${order.customer_id}, ${`Pembayaran berhasil: ${title}`},
            ${`Pesanan #${order.id} lunas. ${order.quantity} e-ticket ${title} sudah ada di Tiket saya.`})
  `;
  // WA e-ticket: dikirim setelah transaksi ini commit; gagal kirim hanya dicatat (whatsapp_logs), tidak membatalkan pelunasan
  queueOrderWhatsApp(order.id, "order_paid");
  queueOrderEmail(order.id, { template: "order_paid" });
  return true;
}
