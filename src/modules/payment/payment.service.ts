import type { TransactionSql } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { expireOrder } from "../../utils/order-expiry";
import { markOrderPaid } from "../../utils/order-payment";
import { seatHoldValid, seatsReclaimable } from "../venue/seat.service";
import { remainingQuotaSql } from "../../utils/quota";
import { PAYMENT_CHANNELS, PAYMENT_CHANNEL_IDS, paymentMode, type PaymentChannel, type PaymentMode, type SimulatedMethod } from "../../utils/payment-mode";
import { amountDue, feeConfig, type FeeConfig } from "../../utils/order-fees";
import {
  isAccessDenied, isCoreChannel, midtrans, midtransConfig, midtransSignature, MidtransError,
  type ChargeInstructions, type MidtransStatus,
} from "./midtrans.client";

type OrderRow = {
  id: number;
  customer_id: number;
  event_id: number;
  ticket_category_id: number;
  quantity: number;
  total_price: string;
  status: string;
  expires_at: Date;
  full_name: string;
  email: string;
  phone: string;
  payment_ref: string | null;
  payment_method: string | null;
  platform_fee: string;
  protection_fee: string;
  payment_channel: string | null;
  payment_details: PaymentDetails | null;
};

/** orders.payment_details (migration 017): instruksi transaksi Midtrans terakhir (= payment_ref). */
export type PaymentDetails =
  | ({ kind: "core"; channel: string; ref: string } & ChargeInstructions)
  | { kind: "snap"; channel: string | null; ref: string; token: string; redirect_url: string };

export type PayResult = {
  ref: string;
  details: PaymentDetails;
  /** kompatibel dengan klien lama (popup Snap); hanya ada untuk transaksi Snap */
  token?: string;
  redirect_url?: string;
};

const webUrl = () => (process.env.WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const payResult = (d: PaymentDetails): PayResult =>
  d.kind === "snap" ? { ref: d.ref, details: d, token: d.token, redirect_url: d.redirect_url } : { ref: d.ref, details: d };

export type PaymentOutcome = "paid" | "expired" | "pending" | "ignored" | "refund_required";
export type RefundReason = "quota" | "seats" | "cancelled" | "rejected" | "duplicate" | "after_refund";

// order_id Midtrans: unik per percobaan bayar, id order Wavy bisa dibaca balik
export const paymentRef = (orderId: number) =>
  `WAVY-${orderId}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
export const orderIdFromRef = (ref: string): number | null => {
  const m = /^WAVY-(\d+)-[a-z0-9]+$/.exec(ref);
  return m ? Number(m[1]) : null;
};

const FAILED = new Set(["expire", "cancel", "deny"]);

export const isSettled = (st: MidtransStatus) =>
  st.transaction_status === "settlement" ||
  (st.transaction_status === "capture" && (st.fraud_status ?? "accept") === "accept");

// Terapkan status transaksi Midtrans ke order. Idempoten: order yang sudah tidak
// pending_payment tidak diubah lagi, jadi notifikasi ganda / cek status berulang aman.
// Aturan umum: setiap pembayaran Midtrans yang masuk (settlement / capture accept) harus berakhir di salah satu:
//   (a) menerbitkan tiket order itu (markOrderPaid), atau
//   (b) tercatat "perlu refund" di payment_refunds (satu baris per order_id Midtrans).
// Tidak ada cabang yang mengabaikan uang masuk.
export async function applyMidtransStatus(st: MidtransStatus): Promise<PaymentOutcome> {
  const orderId = orderIdFromRef(st.order_id);
  if (!orderId) return "ignored";

  const outcome = await sql.begin(async (tx): Promise<PaymentOutcome | "close"> => {
    await expireOrder(tx, orderId);
    const [order] = await tx<OrderRow[]>`SELECT * FROM orders WHERE id = ${orderId} FOR UPDATE`;
    if (!order) return "ignored";
    if (order.status === "paid") {
      // Snap terbayar dua kali (dua percobaan), atau order sudah lunas lewat approve manual / simulasi lalu Snap yang
      // masih terbuka ikut dibayar: pembayaran Midtrans selain yang menerbitkan tiket = perlu refund.
      // (approve manual tidak mengosongkan payment_ref, jadi payment_method ikut dicek)
      const paidBy = order.payment_method === "midtrans" && order.payment_ref === st.order_id;
      if (isSettled(st) && !paidBy) return flagRefund(tx, order, st, "duplicate");
      return "paid";
    }
    // order sudah dibatalkan customer, tapi Snap yang masih terbuka sempat membuat transaksi baru:
    // tutup transaksi itu supaya tidak bisa dibayar (dikerjakan di luar transaksi DB, lihat bawah)
    if (order.status === "cancelled" && st.transaction_status === "pending") return "close";
    // uang masuk setelah order tidak pending lagi: ambil ulang (expired) atau tandai perlu refund
    if (order.status !== "pending_payment" && isSettled(st)) return lateSettlement(tx, order, st);
    if (order.status !== "pending_payment") return order.status === "expired" ? "expired" : "ignored";

    if (isSettled(st)) {
      // kategori seat: hold sudah habis dan kursinya keburu diambil pembeli lain -> tiket tidak bisa diterbitkan.
      // Order dihentikan (expired) dan uangnya dicatat perlu refund; tanpa ini markOrderPaid melempar dan
      // webhook gagal terus tanpa jejak.
      if (!(await seatsReclaimable(tx, order.id))) {
        await tx`UPDATE orders SET status = 'expired' WHERE id = ${orderId}`;
        await tx`DELETE FROM seat_holds WHERE order_id = ${orderId}`;
        return flagRefund(tx, { ...order, status: "expired" }, st, "seats");
      }
      // lunas lewat fungsi yang sama dengan approve manual EO
      await markOrderPaid(tx, order, { method: "midtrans", ref: st.order_id, type: st.payment_type ?? null });
      return "paid";
    }
    // percobaan lama yang gagal tidak boleh membatalkan percobaan bayar yang lebih baru
    if (FAILED.has(st.transaction_status) && order.payment_ref === st.order_id) {
      await tx`UPDATE orders SET status = 'expired' WHERE id = ${orderId}`;
      return "expired";
    }
    return "pending";
  });
  if (outcome !== "close") return outcome;
  await midtrans.expireTransaction(st.order_id).catch(() => {});
  return "ignored";
}

/**
 * Pelunasan Midtrans untuk order yang sudah expired / batal / ditolak / di-refund (webhook terlambat, atau customer membayar di
 * Snap yang masih terbuka). Order dikunci pemanggil (FOR UPDATE).
 *   - expired + kuota kategori masih cukup + (kategori seat) kursinya belum diambil orang lain:
 *     order dihidupkan lagi sebentar lalu dilunasi lewat markOrderPaid (tiket, kursi sold, notifikasi seperti biasa)
 *   - selain itu: tandai perlu refund (dashboard admin/EO), kuota & kursi tidak disentuh, customer diberi notifikasi
 * Idempoten: pembayaran (order_id Midtrans) yang sudah ditandai tidak diproses ulang.
 */
async function lateSettlement(tx: TransactionSql<any>, order: OrderRow, st: MidtransStatus): Promise<PaymentOutcome> {
  const [flagged] = await tx`SELECT 1 FROM payment_refunds WHERE payment_ref = ${st.order_id}`;
  if (flagged) return "refund_required";

  if (order.status === "expired") {
    // urutan lock sama dengan reserveOrder: kategori lalu kursi
    const [cat] = await tx<{ remaining: number }[]>`
      SELECT ${remainingQuotaSql(tx)} AS remaining FROM ticket_categories tc WHERE tc.id = ${order.ticket_category_id} FOR UPDATE
    `;
    if (!cat || cat.remaining < order.quantity) return flagRefund(tx, order, st, "quota");
    if (!(await seatsReclaimable(tx, order.id))) return flagRefund(tx, order, st, "seats");
    await tx`UPDATE orders SET status = 'pending_payment', expires_at = now() + interval '1 minute' WHERE id = ${order.id}`;
    await markOrderPaid(tx, order, { method: "midtrans", ref: st.order_id, type: st.payment_type ?? null });
    return "paid";
  }
  // order di-refund EO: notifikasi ulang untuk pembayaran yang dulu melunasinya sudah tercakup refund order itu
  if (order.status === "refunded" && order.payment_method === "midtrans" && order.payment_ref === st.order_id) return "ignored";
  // cancelled / rejected / refunded, dan status lain yang mungkin ditambah kelak: tidak ada tiket sah -> refund
  const reason: RefundReason =
    order.status === "cancelled" ? "cancelled" : order.status === "rejected" ? "rejected" : "after_refund";
  return flagRefund(tx, order, st, reason);
}

const REFUND_NOTICE: Record<RefundReason, (orderId: number, ref: string) => string> = {
  quota: (id) => `Pembayaran pesanan #${id} masuk setelah pesanan tidak berlaku lagi dan tiketnya sudah habis.`,
  seats: (id) => `Pembayaran pesanan #${id} masuk setelah pesanan tidak berlaku lagi dan kursinya sudah diambil pembeli lain.`,
  cancelled: (id) => `Pembayaran pesanan #${id} masuk setelah pesanan dibatalkan.`,
  rejected: (id) => `Pembayaran pesanan #${id} masuk setelah pesanan ditolak.`,
  after_refund: (id) => `Pembayaran pesanan #${id} masuk setelah pesanan di-refund dan tiketnya dibatalkan.`,
  duplicate: (id, ref) => `Pesanan #${id} sudah lunas; pembayaran kedua (${ref}) tidak menerbitkan tiket tambahan.`,
};

/**
 * Catat satu pembayaran Midtrans sebagai "perlu refund" (tabel payment_refunds, migration 011) + notifikasi customer.
 * payment_ref UNIQUE: notifikasi berulang untuk pembayaran yang sama tidak membuat baris / notifikasi kedua.
 * Order tidak diubah (status, kuota, kursi, tiket tetap).
 */
async function flagRefund(tx: TransactionSql<any>, order: OrderRow, st: MidtransStatus, reason: RefundReason): Promise<PaymentOutcome> {
  const amount = Number(st.gross_amount);
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO payment_refunds (order_id, reason, payment_ref, transaction_id, payment_type, amount)
    VALUES (${order.id}, ${reason}, ${st.order_id}, ${st.transaction_id ?? null}, ${st.payment_type ?? null},
            ${Number.isFinite(amount) && amount >= 0 ? amount : order.total_price})
    ON CONFLICT (payment_ref) DO NOTHING
    RETURNING id
  `;
  if (!row) return "refund_required";
  const [event] = await tx<{ title: string }[]>`SELECT title FROM events WHERE id = ${order.event_id}`;
  const title = reason === "duplicate" ? `Pembayaran ganda: ${event?.title ?? ""}` : `Pembayaran diterima, tiket tidak tersedia: ${event?.title ?? ""}`;
  await tx`
    INSERT INTO notifications (customer_id, title, message)
    VALUES (${order.customer_id}, ${title},
            ${`${REFUND_NOTICE[reason](order.id, st.order_id)} Dana akan dikembalikan oleh penyelenggara; kami akan menghubungimu.`})
  `;
  return "refund_required";
}

export const paymentService = {
  // publik: klien memilih UI bayar (halaman simulasi atau Snap) sesuai mode backend
  // + biaya pembeli (pratinjau checkout memakai rumus yang sama, utils/order-fees.ts) dan kanal Snap yang bisa dipilih
  config(): Result<{ mode: PaymentMode; order_expiry_minutes: number; fees: FeeConfig; payment_channels: PaymentChannel[] }> {
    return ok({ mode: paymentMode(), order_expiry_minutes: 15, fees: feeConfig(), payment_channels: PAYMENT_CHANNEL_IDS });
  },

  // PAYMENT_MODE=simulation: customer menekan "Bayar sekarang" di halaman bayar Wavy.
  // Pemeriksaan sama dengan pelunasan lain (milik customer, masih pending, belum expired) di bawah row lock,
  // lalu markOrderPaid. Order yang sudah lunas -> 409 ORDER_ALREADY_PAID, tidak ada tiket ganda.
  async simulate(customerId: number, id: number, method: SimulatedMethod): Promise<Result<{ id: number; status: string }>> {
    if (!Number.isSafeInteger(id)) return fail(404, "order not found");
    return sql.begin(async (tx): Promise<Result<{ id: number; status: string }>> => {
      await expireOrder(tx, id);
      const [order] = await tx<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} AND customer_id = ${customerId} FOR UPDATE`;
      if (!order) return fail(404, "order not found");
      if (order.status === "paid") return fail(409, "order has already been paid", "ORDER_ALREADY_PAID");
      if (order.status === "expired") return fail(409, "order has expired", "ORDER_EXPIRED");
      if (order.status !== "pending_payment") return fail(409, "order is not pending payment", "ORDER_NOT_PENDING");
      // kategori seat: bayar setelah hold kursi habis ditolak
      const seats = await seatHoldValid(tx, id);
      if (!seats.ok) return seats;
      await markOrderPaid(tx, order, { method: "simulation", type: method });
      return ok({ id: order.id, status: "paid" });
    });
  },

  /**
   * Buat (atau pakai ulang) transaksi Midtrans untuk order pending.
   *   - qris / bca_va / gopay: Core API /v2/charge -> QR / nomor VA / deeplink asli ditampilkan di halaman bayar Wavy.
   *     Akun tanpa akses Core API (401/403) -> otomatis Snap untuk kanal yang sama.
   *   - kartu & kanal lain: Snap (redirect_url halaman Midtrans, kembali ke halaman bayar Wavy lewat callbacks.finish).
   * Idempoten: transaksi yang masih berlaku (payment_details.ref = payment_ref) dikembalikan lagi, jadi refresh,
   * klik ganda, atau dua tab tidak membuat transaksi kedua. Baris order dikunci (FOR UPDATE) selama transaksi dibuat.
   */
  async pay(customerId: number, id: number): Promise<Result<PayResult>> {
    if (!midtransConfig().configured) return fail(503, "payment gateway is not configured", "PAYMENT_NOT_CONFIGURED");
    if (!Number.isSafeInteger(id)) return fail(404, "order not found");

    await expireOrder(sql, id);
    try {
      return await sql.begin(async (tx): Promise<Result<PayResult>> => {
        const [order] = await tx<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} AND customer_id = ${customerId} FOR UPDATE`;
        if (!order) return fail(404, "order not found");
        if (order.status === "expired") return fail(409, "order has expired", "ORDER_EXPIRED");
        if (order.status !== "pending_payment") return fail(409, "order is not pending payment", "ORDER_NOT_PENDING");

        const minutes = Math.floor((new Date(order.expires_at).getTime() - Date.now()) / 60000);
        if (minutes < 1) return fail(409, "order has expired", "ORDER_EXPIRED");

        const existing = order.payment_details;
        if (existing && order.payment_ref && existing.ref === order.payment_ref) return ok(payResult(existing));

        const ref = paymentRef(order.id);
        const channel = order.payment_channel;
        const common = {
          orderId: ref,
          // harga tiket + biaya platform + proteksi (sama dengan Grand Total di checkout)
          grossAmount: amountDue(order),
          expiryMinutes: minutes,
          customer: { first_name: order.full_name, email: order.email, phone: order.phone },
        };
        const backToWavy = `${webUrl()}/orders/${order.id}/pay`;

        let details: PaymentDetails | null = null;
        if (isCoreChannel(channel)) {
          try {
            const charged = await midtrans.charge({ ...common, channel, callbackUrl: backToWavy });
            details = { kind: "core", channel, ref, ...charged };
          } catch (err) {
            if (!isAccessDenied(err)) throw err;
          }
        }
        if (!details) {
          const snap = await midtrans.createSnapTransaction({
            ...common,
            enabledPayments: channel && channel in PAYMENT_CHANNELS ? PAYMENT_CHANNELS[channel as PaymentChannel] : undefined,
            finishUrl: backToWavy,
          });
          details = { kind: "snap", channel, ref, token: snap.token, redirect_url: snap.redirect_url };
        }
        // payment_ref = percobaan terakhir; status order hanya diubah oleh notifikasi / cek status
        await tx`UPDATE orders SET payment_ref = ${ref}, payment_details = ${tx.json(details as never)} WHERE id = ${order.id}`;
        return ok(payResult(details));
      });
    } catch (err) {
      if (err instanceof MidtransError) return fail(502, err.message, "PAYMENT_GATEWAY_ERROR");
      throw err;
    }
  },

  /** Instruksi bayar yang tersimpan + status order, tanpa membuat transaksi (halaman konfirmasi / instruksi). */
  async details(customerId: number, id: number): Promise<Result<{ status: string; expires_at: Date | null; details: PaymentDetails | null }>> {
    if (!Number.isSafeInteger(id)) return fail(404, "order not found");
    await expireOrder(sql, id);
    const [order] = await sql<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} AND customer_id = ${customerId}`;
    if (!order) return fail(404, "order not found");
    const current = order.payment_details && order.payment_details.ref === order.payment_ref ? order.payment_details : null;
    return ok({ status: order.status, expires_at: order.expires_at, details: current });
  },

  async notification(body: Partial<MidtransStatus>): Promise<Result<{ outcome: PaymentOutcome }>> {
    const cfg = midtransConfig();
    if (!cfg.configured) return fail(503, "payment gateway is not configured", "PAYMENT_NOT_CONFIGURED");
    const { order_id, status_code, gross_amount, signature_key, transaction_status } = body;
    if (!order_id || !status_code || !gross_amount || !signature_key || !transaction_status) {
      return fail(400, "incomplete notification", "VALIDATION_ERROR");
    }
    if (midtransSignature(order_id, status_code, gross_amount, cfg.serverKey) !== signature_key) {
      return fail(403, "invalid signature", "INVALID_SIGNATURE");
    }
    return ok({ outcome: await applyMidtransStatus(body as MidtransStatus) });
  },

  // Untuk localhost tanpa webhook: tanya Midtrans lalu terapkan logika yang sama.
  async status(customerId: number, id: number): Promise<Result<{ status: string; outcome: PaymentOutcome }>> {
    const [order] = await sql<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} AND customer_id = ${customerId}`;
    if (!order) return fail(404, "order not found");

    let outcome: PaymentOutcome = "ignored";
    // expired juga dicek: pembayaran yang masuk terlambat diambil ulang / ditandai perlu refund (lateSettlement)
    const checkable = order.status === "pending_payment" || order.status === "expired";
    if (checkable && order.payment_ref && midtransConfig().configured) {
      try {
        const st = await midtrans.getStatus(order.payment_ref);
        outcome = st ? await applyMidtransStatus(st) : "pending";
      } catch (err) {
        if (err instanceof MidtransError) return fail(502, err.message, "PAYMENT_GATEWAY_ERROR");
        throw err;
      }
    }
    await expireOrder(sql, id);
    const [fresh] = await sql<{ status: string }[]>`SELECT status FROM orders WHERE id = ${id}`;
    return ok({ status: fresh.status, outcome });
  },
};
