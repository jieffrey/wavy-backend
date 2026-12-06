import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { midtrans, midtransSignature, type MidtransStatus } from "../src/modules/payment/midtrans.client";
import { paymentService } from "../src/modules/payment/payment.service";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, orderBody, orderStatus, sql } from "./helpers";

// Pembayaran Midtrans yang tidak bisa dipakai apa adanya (migration 010 + 011):
//   - masuk setelah order tidak pending: expired + kuota/kursi masih ada -> diambil ulang & lunas; selain itu perlu refund
//   - Snap terbayar dua kali di order yang sama -> pembayaran kedua perlu refund ('duplicate')
// Flag disimpan per pembayaran di payment_refunds dan tampil di dashboard admin/EO.

const SERVER_KEY = "SB-Mid-server-test-key";
const original = { ...midtrans };
let statusReply: MidtransStatus | null = null;

beforeAll(() => {
  process.env.MIDTRANS_SERVER_KEY = SERVER_KEY;
  midtrans.getStatus = async () => statusReply;
  midtrans.expireTransaction = async () => {};
});
afterAll(() => {
  Object.assign(midtrans, original);
  delete process.env.MIDTRANS_SERVER_KEY;
});
beforeEach(() => {
  statusReply = null;
});

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const refOf = (id: number) => `WAVY-${id}-late${Math.random().toString(36).slice(2, 6)}`;
const settlement = (ref: string): MidtransStatus & { signature_key: string } => ({
  order_id: ref,
  status_code: "200",
  gross_amount: "200000.00",
  transaction_status: "settlement",
  payment_type: "bank_transfer",
  transaction_id: `tx-${ref}`,
  signature_key: midtransSignature(ref, "200", "200000.00", SERVER_KEY),
});
const notify = (ref: string) => call("POST", "/payments/midtrans/notification", undefined, settlement(ref));

async function setRef(orderId: number) {
  const ref = refOf(orderId);
  await sql`UPDATE orders SET payment_ref = ${ref} WHERE id = ${orderId}`;
  return ref;
}
const tickets = async (orderId: number) =>
  (await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM tickets WHERE order_id = ${orderId}`)[0].n;
type RefundRow = { reason: string; payment_ref: string; transaction_id: string | null; amount: number; handled_at: Date | null };
const refundsOf = async (orderId: number): Promise<RefundRow[]> => [
  ...(await sql<RefundRow[]>`SELECT reason, payment_ref, transaction_id, amount, handled_at FROM payment_refunds WHERE order_id = ${orderId} ORDER BY id`),
];
const notificationCount = async (customerId: number) =>
  (await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM notifications WHERE customer_id = ${customerId}`)[0].n;
const soldOf = async (categoryId: number) =>
  (await sql<{ sold: number }[]>`SELECT sold FROM ticket_categories WHERE id = ${categoryId}`)[0].sold;

async function createOrganizer() {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES (${`EO ${uniq()}`}, ${`eo-${uniq()}@test.local`}, 'x', 'active', now()) RETURNING id
  `;
  return { id: Number(o.id), token: signBackstage("organizer", o.id) };
}

describe("pembayaran terlambat, kategori per section", () => {
  test("order expired, kuota masih ada -> diambil ulang dan lunas (tiket terbit, sold bertambah)", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 2, -1);
    const ref = await setRef(id);
    const res = await notify(ref);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("paid");
    expect(await orderStatus(id)).toBe("paid");
    expect(await tickets(id)).toBe(2);
    expect(await soldOf(ev.categoryId)).toBe(2);
    const [o] = await sql<{ payment_method: string; payment_ref: string }[]>`
      SELECT payment_method, payment_ref FROM orders WHERE id = ${id}
    `;
    expect(o).toEqual({ payment_method: "midtrans", payment_ref: ref });
    expect(await refundsOf(id)).toEqual([]);
    // notifikasi ganda: idempoten
    expect((await notify(ref)).body.outcome).toBe("paid");
    expect(await tickets(id)).toBe(2);
  });

  test("order expired, kuota sudah habis -> perlu refund; kuota & tiket tidak berubah; idempoten", async () => {
    const ev = await createEventWithCategory({ quota: 2 });
    const late = await createCustomer();
    const other = await createCustomer();
    const id = await insertPendingOrder(late.id, ev.eventId, ev.categoryId, 2, -1);
    await insertPendingOrder(other.id, ev.eventId, ev.categoryId, 2, 15); // kuota sudah dipakai order lain
    const ref = await setRef(id);

    const res = await notify(ref);
    expect(res.body.outcome).toBe("refund_required");
    expect(await orderStatus(id)).toBe("expired");
    expect(await tickets(id)).toBe(0);
    expect(await soldOf(ev.categoryId)).toBe(0);
    expect(await refundsOf(id)).toEqual([
      { reason: "quota", payment_ref: ref, transaction_id: `tx-${ref}`, amount: 200000, handled_at: null },
    ]);
    // customer diberi tahu sekali saja walau notifikasi Midtrans datang berulang
    expect((await notify(ref)).body.outcome).toBe("refund_required");
    expect(await refundsOf(id)).toHaveLength(1);
    expect(await notificationCount(late.id)).toBe(1);
  });

  test("order dibatalkan customer lalu uang masuk -> perlu refund (tidak dihidupkan lagi)", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    await sql`UPDATE orders SET status = 'cancelled' WHERE id = ${id}`;
    const ref = await setRef(id);
    expect((await notify(ref)).body.outcome).toBe("refund_required");
    expect(await orderStatus(id)).toBe("cancelled");
    expect((await refundsOf(id)).map((x) => x.reason)).toEqual(["cancelled"]);
  });

  test("cek status (tanpa webhook) juga menangani order expired yang ternyata sudah dibayar", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, -1);
    const ref = await setRef(id);
    statusReply = settlement(ref);
    const res = await call("GET", `/orders/${id}/payment-status`, c.token);
    expect(res.body).toEqual({ status: "paid", outcome: "paid" });
  });
});

describe("pembayaran terlambat, kategori seat", () => {
  /** kategori seat di A1; order pending 1 kursi lewat API lalu dibuat expired. */
  async function expiredSeatOrder(organizerId?: number) {
    const ev = await createEventWithCategory({ quota: 50, organizerId });
    const [cat] = await sql<{ id: number }[]>`
      INSERT INTO ticket_categories (event_id, name, price, quota, selection_mode)
      VALUES (${ev.eventId}, 'Kursi', 100000, 1, 'seat') RETURNING id
    `;
    const seatCat = Number(cat.id);
    const admin = signBackstage("admin", (await createAdmin()).id);
    const map = await call("PUT", `/backstage/events/${ev.eventId}/venue`, admin, {
      template_key: "stadium-outdoor",
      sections: [{ key: "A1", category_id: seatCat }],
    });
    expect(map.status).toBe(200);
    const c = await createCustomer();
    const seat = { section: "A1", row: 1, seat: 1 };
    expect((await call("POST", `/concerts/${ev.eventId}/seats/hold`, c.token, { seats: [seat] })).status).toBe(200);
    const order = await call("POST", "/orders", c.token, { ...orderBody(Number(ev.eventId), seatCat, 1), seats: [seat] });
    expect(order.status).toBe(201);
    const id = Number(order.body.id);
    await sql`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = ${id}`;
    await sql`UPDATE seat_holds SET expires_at = now() - interval '1 second' WHERE order_id = ${id}`;
    return { eventId: Number(ev.eventId), seatCat, id, seat, ref: await setRef(id) };
  }

  test("kursi masih kosong -> diambil ulang, kursi sold, tiket membawa kursinya", async () => {
    const o = await expiredSeatOrder();
    expect((await notify(o.ref)).body.outcome).toBe("paid");
    const [t] = await sql<{ section_key: string; row_no: number; seat_no: number; status: string }[]>`
      SELECT s.section_key, s.row_no, s.seat_no, s.status FROM tickets t JOIN event_seats s ON s.id = t.seat_id
      WHERE t.order_id = ${o.id}
    `;
    expect(t).toEqual({ section_key: "A1", row_no: 1, seat_no: 1, status: "sold" });
  });

  test("kursi sudah ditahan orang lain -> perlu refund (alasan kursi), kursi tidak berpindah", async () => {
    const o = await expiredSeatOrder();
    const other = await createCustomer();
    expect((await call("POST", `/concerts/${o.eventId}/seats/hold`, other.token, { seats: [o.seat] })).status).toBe(200);
    expect((await notify(o.ref)).body.outcome).toBe("refund_required");
    expect(await orderStatus(o.id)).toBe("expired");
    expect((await refundsOf(o.id)).map((x) => x.reason)).toEqual(["seats"]);
    expect(await tickets(o.id)).toBe(0);
    const [h] = await sql<{ customer_id: number }[]>`
      SELECT h.customer_id FROM seat_holds h JOIN event_seats s ON s.id = h.seat_id
      WHERE s.event_id = ${o.eventId} AND s.row_no = 1 AND s.seat_no = 1 AND s.section_key = 'A1'
    `;
    expect(Number(h.customer_id)).toBe(Number(other.id));
  });
});

describe("Snap terbayar dua kali", () => {
  test("pembayaran kedua -> perlu refund 'duplicate' (ref & transaction id dicatat); order, tiket, kuota tetap", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 2, 15);
    const first = await setRef(id); // percobaan Snap pertama (masih terbuka di tab lain)
    const second = await setRef(id); // percobaan kedua = payment_ref terakhir
    expect((await notify(second)).body.outcome).toBe("paid");
    expect(await tickets(id)).toBe(2);
    expect(await notificationCount(c.id)).toBe(1); // "Pembayaran berhasil"

    expect((await notify(first)).body.outcome).toBe("refund_required");
    expect(await orderStatus(id)).toBe("paid");
    expect(await tickets(id)).toBe(2);
    expect(await soldOf(ev.categoryId)).toBe(2);
    const [o] = await sql<{ payment_ref: string }[]>`SELECT payment_ref FROM orders WHERE id = ${id}`;
    expect(o.payment_ref).toBe(second); // pembayaran yang menerbitkan tiket tidak berubah
    expect(await refundsOf(id)).toEqual([
      { reason: "duplicate", payment_ref: first, transaction_id: `tx-${first}`, amount: 200000, handled_at: null },
    ]);
    const [n] = await sql<{ title: string; message: string }[]>`
      SELECT title, message FROM notifications WHERE customer_id = ${c.id} ORDER BY id DESC LIMIT 1
    `;
    expect(n.title).toStartWith("Pembayaran ganda");
    expect(n.message).toContain(first);
  });

  test("notifikasi Midtrans berulang untuk pembayaran kedua tidak membuat flag / notifikasi dobel", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const first = await setRef(id);
    const second = await setRef(id);
    expect((await notify(first)).body.outcome).toBe("paid");
    for (let i = 0; i < 3; i++) expect((await notify(second)).body.outcome).toBe("refund_required");
    // bersamaan juga tetap satu baris (payment_ref UNIQUE + row lock order)
    const burst = await Promise.all([notify(second), notify(second)]);
    expect(burst.map((r) => r.body.outcome)).toEqual(["refund_required", "refund_required"]);
    expect(await refundsOf(id)).toHaveLength(1);
    expect(await notificationCount(c.id)).toBe(2); // lunas + pembayaran ganda
    // notifikasi ulang pembayaran yang sah tetap "paid", tidak di-flag
    expect((await notify(first)).body.outcome).toBe("paid");
    expect(await refundsOf(id)).toHaveLength(1);
    expect(await tickets(id)).toBe(1);
  });

  test("order sudah lunas lewat simulasi / approve manual lalu Midtrans settle -> duplicate", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const ref = await setRef(id);
    expect((await paymentService.simulate(c.id, id, "va_bca")).ok).toBe(true); // payment_ref Snap tetap tersimpan
    expect(await orderStatus(id)).toBe("paid");
    expect((await notify(ref)).body.outcome).toBe("refund_required");
    expect((await refundsOf(id)).map((x) => x.reason)).toEqual(["duplicate"]);
    expect(await tickets(id)).toBe(1);
  });

  test("status gagal / pending untuk percobaan lain tidak mengubah order lunas", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const first = await setRef(id);
    const second = await setRef(id);
    expect((await notify(second)).body.outcome).toBe("paid");
    const expire = { ...settlement(first), transaction_status: "expire", status_code: "407", signature_key: midtransSignature(first, "407", "200000.00", SERVER_KEY) };
    expect((await call("POST", "/payments/midtrans/notification", undefined, expire)).body.outcome).toBe("paid");
    expect(await orderStatus(id)).toBe("paid");
    expect(await refundsOf(id)).toEqual([]);
  });
});

describe("dashboard: perlu refund", () => {
  test("tampil di dashboard admin & EO pemilik saja; ditandai selesai dengan catatan lalu hilang", async () => {
    const eo = await createOrganizer();
    const otherEo = await createOrganizer();
    const ev = await createEventWithCategory({ quota: 1, organizerId: eo.id });
    const late = await createCustomer();
    const id = await insertPendingOrder(late.id, ev.eventId, ev.categoryId, 1, -1);
    await insertPendingOrder((await createCustomer()).id, ev.eventId, ev.categoryId, 1, 15);
    const ref = await setRef(id);
    expect((await notify(ref)).body.outcome).toBe("refund_required");

    const orderIds = (b: { refunds_required: { order_id: number }[] }) => b.refunds_required.map((r) => Number(r.order_id));
    const admin = signBackstage("admin", (await createAdmin()).id);
    expect(orderIds((await call("GET", "/backstage/dashboard", admin)).body)).toContain(id);
    const mine = await call("GET", "/backstage/dashboard", eo.token);
    expect(orderIds(mine.body)).toEqual([id]);
    const item = mine.body.refunds_required[0];
    expect(item).toMatchObject({ reason: "quota", status: "expired", quantity: 1, payment_ref: ref, transaction_id: `tx-${ref}` });
    const refundId = Number(item.id);
    expect(orderIds((await call("GET", "/backstage/dashboard", otherEo.token)).body)).toEqual([]);

    // EO lain tidak boleh menandai; catatan internal wajib; id tidak dikenal -> 404
    const url = `/backstage/refunds/${refundId}/handled`;
    expect((await call("POST", url, otherEo.token, { internal_note: "x" })).status).toBe(403);
    expect((await call("POST", url, eo.token, { internal_note: " " })).status).toBe(400);
    expect((await call("POST", url, eo.token, { note: "format lama" })).status).toBe(400);
    expect((await call("POST", "/backstage/refunds/999999999/handled", admin, { internal_note: "x" })).status).toBe(404);
    const done = await call("POST", url, eo.token, { internal_note: "Transfer balik BCA 6 Des, ref 8812" });
    expect(done.status).toBe(200);
    const [r] = await sql<{ internal_note: string; customer_message: string; handled_by_organizer: number; handled_at: Date | null }[]>`
      SELECT internal_note, customer_message, handled_by_organizer, handled_at FROM payment_refunds WHERE id = ${refundId}
    `;
    expect(r.internal_note).toBe("Transfer balik BCA 6 Des, ref 8812");
    expect(r.customer_message).toBe(""); // opsional
    expect(Number(r.handled_by_organizer)).toBe(eo.id);
    expect(r.handled_at).not.toBeNull();
    expect(orderIds((await call("GET", "/backstage/dashboard", eo.token)).body)).toEqual([]);
    // kedua kali -> 409
    const again = await call("POST", url, admin, { internal_note: "lagi" });
    expect(again.body.error.code).toBe("REFUND_NOT_REQUIRED");
  });

  test("customer: status refund selalu terlihat, customer_message tampil, internal_note tidak pernah dikirim", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const first = await setRef(id);
    const second = await setRef(id);
    await notify(second);
    await notify(first); // duplicate

    const view = async () => {
      const detail = await call("GET", `/orders/${id}`, c.token);
      const list = await call("GET", "/orders/history", c.token);
      expect(detail.status).toBe(200);
      return { detail: detail.body, listed: (list.body as { id: number }[]).find((o) => Number(o.id) === id) as any, raw: JSON.stringify([detail.body, list.body]) };
    };
    const before = await view();
    expect(before.detail.refunds).toEqual([
      expect.objectContaining({ reason: "duplicate", handled_at: null, customer_message: "", amount: 200000 }),
    ]);
    expect(before.listed.refunds).toHaveLength(1);

    const [{ id: refundId }] = await sql<{ id: number }[]>`SELECT id FROM payment_refunds WHERE order_id = ${id}`;
    const admin = signBackstage("admin", (await createAdmin()).id);
    const done = await call("POST", `/backstage/refunds/${refundId}/handled`, admin, {
      internal_note: "RAHASIA-rekening-0123 diproses Bu Sari",
      customer_message: "Dana Rp200.000 sudah dikembalikan ke rekening asal pada 6 Des.",
    });
    expect(done.status).toBe(200);
    const after = await view();
    expect(after.detail.refunds[0]).toMatchObject({ customer_message: "Dana Rp200.000 sudah dikembalikan ke rekening asal pada 6 Des." });
    expect(after.detail.refunds[0].handled_at).not.toBeNull();
    expect(after.raw).not.toContain("RAHASIA");
    expect(after.raw).not.toContain("internal_note");
  });
});

describe("aturan umum: setiap uang masuk berakhir di tiket sah atau perlu refund", () => {
  const admin = async () => signBackstage("admin", (await createAdmin()).id);
  /** order lunas lewat Midtrans (ref pertama) lalu di-refund EO/admin -> status refunded, tiket dihapus */
  async function refundedOrder() {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const paidRef = await setRef(id);
    expect((await notify(paidRef)).body.outcome).toBe("paid");
    expect((await call("POST", `/backstage/orders/${id}/refund`, await admin())).status).toBe(200);
    expect(await orderStatus(id)).toBe("refunded");
    return { ev, c, id, paidRef };
  }

  test("order sudah di-refund lalu settlement baru -> perlu refund 'after_refund'; berulang tidak dobel", async () => {
    const { ev, c, id } = await refundedOrder();
    const before = await notificationCount(c.id);
    const late = refOf(id); // Snap lain yang masih terbuka ikut dibayar
    for (let i = 0; i < 3; i++) expect((await notify(late)).body.outcome).toBe("refund_required");
    const burst = await Promise.all([notify(late), notify(late)]);
    expect(burst.map((r) => r.body.outcome)).toEqual(["refund_required", "refund_required"]);
    expect(await refundsOf(id)).toEqual([
      { reason: "after_refund", payment_ref: late, transaction_id: `tx-${late}`, amount: 200000, handled_at: null },
    ]);
    expect(await notificationCount(c.id)).toBe(before + 1);
    expect(await orderStatus(id)).toBe("refunded");
    expect(await tickets(id)).toBe(0);
    expect(await soldOf(ev.categoryId)).toBe(0);
    // tampil di dashboard dengan alasan terpisah
    const dash = await call("GET", "/backstage/dashboard", await admin());
    expect(dash.body.refunds_required.find((r: { payment_ref: string }) => r.payment_ref === late)).toMatchObject({ reason: "after_refund", status: "refunded" });
  });

  test("notifikasi ulang untuk pembayaran yang dulu melunasi order yang kini di-refund -> tidak di-flag", async () => {
    const { id, paidRef } = await refundedOrder();
    for (let i = 0; i < 2; i++) expect((await notify(paidRef)).body.outcome).toBe("ignored");
    expect(await refundsOf(id)).toEqual([]);
  });

  test("order lunas lewat approve manual lalu di-refund, Snap lamanya settle -> after_refund", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    const snapRef = await setRef(id);
    const token = await admin();
    expect((await call("POST", `/backstage/orders/${id}/verify`, token, { approve: true })).status).toBe(200);
    expect((await call("POST", `/backstage/orders/${id}/refund`, token)).status).toBe(200);
    expect((await notify(snapRef)).body.outcome).toBe("refund_required");
    expect((await refundsOf(id)).map((r) => r.reason)).toEqual(["after_refund"]);
  });

  test("order pending kategori seat: hold habis & kursi diambil orang lain -> expired + perlu refund 'seats' (bukan 500)", async () => {
    const ev = await createEventWithCategory({ quota: 50 });
    const [cat] = await sql<{ id: number }[]>`
      INSERT INTO ticket_categories (event_id, name, price, quota, selection_mode)
      VALUES (${ev.eventId}, 'Kursi', 100000, 1, 'seat') RETURNING id
    `;
    const seatCat = Number(cat.id);
    expect((await call("PUT", `/backstage/events/${ev.eventId}/venue`, await admin(), {
      template_key: "stadium-outdoor", sections: [{ key: "A1", category_id: seatCat }],
    })).status).toBe(200);
    const c = await createCustomer();
    const seat = { section: "A1", row: 1, seat: 1 };
    expect((await call("POST", `/concerts/${ev.eventId}/seats/hold`, c.token, { seats: [seat] })).status).toBe(200);
    const order = await call("POST", "/orders", c.token, { ...orderBody(Number(ev.eventId), seatCat, 1), seats: [seat] });
    expect(order.status).toBe(201);
    const id = Number(order.body.id);
    // order masih pending, tapi hold kursinya sudah habis dan pembeli lain menahan kursi itu
    await sql`UPDATE seat_holds SET expires_at = now() - interval '1 second' WHERE order_id = ${id}`;
    const other = await createCustomer();
    expect((await call("POST", `/concerts/${ev.eventId}/seats/hold`, other.token, { seats: [seat] })).status).toBe(200);
    const ref = await setRef(id);

    const res = await notify(ref);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("refund_required");
    expect(await orderStatus(id)).toBe("expired");
    expect(await tickets(id)).toBe(0);
    expect((await refundsOf(id)).map((r) => r.reason)).toEqual(["seats"]);
    // kursi tetap ditahan pembeli lain
    const [h] = await sql<{ customer_id: number }[]>`
      SELECT h.customer_id FROM seat_holds h JOIN event_seats s ON s.id = h.seat_id
      WHERE s.event_id = ${ev.eventId} AND s.section_key = 'A1' AND s.row_no = 1 AND s.seat_no = 1
    `;
    expect(Number(h.customer_id)).toBe(Number(other.id));
    // berulang: tetap satu flag
    for (let i = 0; i < 2; i++) expect((await notify(ref)).body.outcome).toBe("refund_required");
    expect(await refundsOf(id)).toHaveLength(1);
  });

  test("semua status order: settlement baru -> tiket order itu terbit dengan ref tsb ATAU tercatat perlu refund", async () => {
    const ev = await createEventWithCategory({ quota: 1 });
    const statuses = ["pending_payment", "paid", "expired", "cancelled", "rejected", "refunded"] as const;
    // kuota 1 dipakai order lain supaya order expired tidak bisa diambil ulang
    await insertPendingOrder((await createCustomer()).id, ev.eventId, ev.categoryId, 1, 15);
    const results: Record<string, string> = {};
    for (const status of statuses) {
      const c = await createCustomer();
      const big = await createEventWithCategory({ quota: 5 });
      const useEv = status === "expired" ? ev : big;
      const id = await insertPendingOrder(c.id, useEv.eventId, useEv.categoryId, 1, status === "expired" ? -1 : 15);
      if (status !== "pending_payment" && status !== "expired") {
        await sql`UPDATE orders SET status = ${status}, payment_method = ${status === "paid" || status === "refunded" ? "manual" : null},
                  paid_at = ${status === "paid" || status === "refunded" ? new Date() : null} WHERE id = ${id}`;
      }
      const ref = refOf(id);
      results[status] = (await notify(ref)).body.outcome;
      const [o] = await sql<{ status: string; payment_ref: string | null }[]>`SELECT status, payment_ref FROM orders WHERE id = ${id}`;
      const issued = o.status === "paid" && o.payment_ref === ref && (await tickets(id)) === 1;
      const flagged = (await refundsOf(id)).some((r) => r.payment_ref === ref);
      expect({ status, ok: issued !== flagged }).toEqual({ status, ok: true });
    }
    expect(results).toEqual({
      pending_payment: "paid",
      paid: "refund_required",
      expired: "refund_required",
      cancelled: "refund_required",
      rejected: "refund_required",
      refunded: "refund_required",
    });
  });
});
