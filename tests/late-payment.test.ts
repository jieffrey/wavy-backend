import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { midtrans, midtransSignature, type MidtransStatus } from "../src/modules/payment/midtrans.client";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, orderBody, orderStatus, sql } from "./helpers";

// Pembayaran Midtrans yang masuk setelah order tidak pending lagi (migration 010):
//   expired + kuota/kursi masih ada -> diambil ulang & lunas; selain itu -> "perlu refund" di dashboard admin/EO.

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
    const [o] = await sql<{ payment_method: string; payment_ref: string; refund_required_at: Date | null }[]>`
      SELECT payment_method, payment_ref, refund_required_at FROM orders WHERE id = ${id}
    `;
    expect(o).toEqual({ payment_method: "midtrans", payment_ref: ref, refund_required_at: null });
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
    const [o] = await sql<{ refund_reason: string; payment_ref: string; payment_method: string }[]>`
      SELECT refund_reason, payment_ref, payment_method FROM orders WHERE id = ${id}
    `;
    expect(o).toEqual({ refund_reason: "quota", payment_ref: ref, payment_method: "midtrans" });
    // customer diberi tahu sekali saja walau notifikasi Midtrans datang berulang
    expect((await notify(ref)).body.outcome).toBe("refund_required");
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM notifications WHERE customer_id = ${late.id}`;
    expect(n).toBe(1);
  });

  test("order dibatalkan customer lalu uang masuk -> perlu refund (tidak dihidupkan lagi)", async () => {
    const ev = await createEventWithCategory({ quota: 5 });
    const c = await createCustomer();
    const id = await insertPendingOrder(c.id, ev.eventId, ev.categoryId, 1, 15);
    await sql`UPDATE orders SET status = 'cancelled' WHERE id = ${id}`;
    const ref = await setRef(id);
    expect((await notify(ref)).body.outcome).toBe("refund_required");
    expect(await orderStatus(id)).toBe("cancelled");
    const [o] = await sql<{ refund_reason: string }[]>`SELECT refund_reason FROM orders WHERE id = ${id}`;
    expect(o.refund_reason).toBe("cancelled");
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
    const [r] = await sql<{ refund_reason: string; status: string }[]>`SELECT refund_reason, status FROM orders WHERE id = ${o.id}`;
    expect(r).toEqual({ refund_reason: "seats", status: "expired" });
    expect(await tickets(o.id)).toBe(0);
    const [h] = await sql<{ customer_id: number }[]>`
      SELECT h.customer_id FROM seat_holds h JOIN event_seats s ON s.id = h.seat_id
      WHERE s.event_id = ${o.eventId} AND s.row_no = 1 AND s.seat_no = 1 AND s.section_key = 'A1'
    `;
    expect(Number(h.customer_id)).toBe(Number(other.id));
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
    expect((await notify(await setRef(id))).body.outcome).toBe("refund_required");

    const ids = (b: { refunds_required: { id: number }[] }) => b.refunds_required.map((r) => Number(r.id));
    const admin = signBackstage("admin", (await createAdmin()).id);
    expect(ids((await call("GET", "/backstage/dashboard", admin)).body)).toContain(id);
    const mine = await call("GET", "/backstage/dashboard", eo.token);
    expect(ids(mine.body)).toEqual([id]);
    expect(mine.body.refunds_required[0]).toMatchObject({ refund_reason: "quota", status: "expired", quantity: 1 });
    expect(ids((await call("GET", "/backstage/dashboard", otherEo.token)).body)).toEqual([]);

    // EO lain tidak boleh menandai; catatan wajib
    expect((await call("POST", `/backstage/orders/${id}/refund-handled`, otherEo.token, { note: "x" })).status).toBe(403);
    expect((await call("POST", `/backstage/orders/${id}/refund-handled`, eo.token, { note: " " })).status).toBe(400);
    const done = await call("POST", `/backstage/orders/${id}/refund-handled`, eo.token, { note: "Transfer balik BCA 6 Des" });
    expect(done.status).toBe(200);
    const [o] = await sql<{ refund_note: string; refund_handled_by_organizer: number; refund_handled_at: Date | null }[]>`
      SELECT refund_note, refund_handled_by_organizer, refund_handled_at FROM orders WHERE id = ${id}
    `;
    expect(o.refund_note).toBe("Transfer balik BCA 6 Des");
    expect(Number(o.refund_handled_by_organizer)).toBe(eo.id);
    expect(o.refund_handled_at).not.toBeNull();
    expect(ids((await call("GET", "/backstage/dashboard", eo.token)).body)).toEqual([]);
    // kedua kali / order yang tidak perlu refund -> 409
    const again = await call("POST", `/backstage/orders/${id}/refund-handled`, admin, { note: "lagi" });
    expect(again.body.error.code).toBe("REFUND_NOT_REQUIRED");
  });
});
