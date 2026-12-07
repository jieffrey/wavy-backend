import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { call, createCustomer, createEventWithCategory, insertPendingOrder, orderStatus, sql } from "./helpers";
import { midtrans, midtransSignature, MidtransError, type ChargeRequest, type MidtransStatus } from "../src/modules/payment/midtrans.client";

// Midtrans di-mock: tidak ada request jaringan ke sandbox.
const SERVER_KEY = "SB-Mid-server-test-key";
const original = { ...midtrans };
let snapCalls: { orderId: string; grossAmount: number; expiryMinutes: number; enabledPayments?: readonly string[]; finishUrl?: string }[] = [];
let chargeCalls: ChargeRequest[] = [];
// null = charge berhasil; angka = Midtrans menolak dengan HTTP itu
let chargeFails: number | null = null;
let statusReply: MidtransStatus | null = null;

beforeAll(() => {
  process.env.MIDTRANS_SERVER_KEY = SERVER_KEY;
  midtrans.createSnapTransaction = async (req) => {
    snapCalls.push(req);
    return { token: `tok-${req.orderId}`, redirect_url: `https://app.sandbox.midtrans.com/snap/v4/redirection/${req.orderId}` };
  };
  midtrans.getStatus = async () => statusReply;
  midtrans.charge = async (req) => {
    chargeCalls.push(req);
    if (chargeFails) throw new MidtransError(`charge ${chargeFails}`, chargeFails);
    const base = { transaction_id: `trx-${req.orderId}`, transaction_status: "pending", expiry_time: "2026-12-07 20:00:00",
      qr_string: null, qr_url: null, deeplink_url: null, va_number: null, bank: null };
    if (req.channel === "qris") return { ...base, qr_string: "00020101021226620014COM.GO-JEK.WWW", qr_url: `https://api.sandbox.midtrans.com/v2/qris/trx-${req.orderId}/qr-code` };
    if (req.channel === "bca_va") return { ...base, va_number: "12345678901", bank: "bca" };
    return { ...base, qr_url: `https://api.sandbox.midtrans.com/v2/gopay/trx-${req.orderId}/qr-code`, deeplink_url: "https://simulator.sandbox.midtrans.com/gopay/ui/checkout" };
  };
});

afterAll(() => {
  Object.assign(midtrans, original);
  delete process.env.MIDTRANS_SERVER_KEY;
});

beforeEach(() => {
  snapCalls = [];
  chargeCalls = [];
  chargeFails = null;
  statusReply = null;
});

const notif = (orderId: string, transaction_status: string, extra: Partial<MidtransStatus> = {}) => {
  const status_code = transaction_status === "settlement" || transaction_status === "capture" ? "200" : "202";
  const gross_amount = "200000.00";
  return {
    order_id: orderId,
    status_code,
    gross_amount,
    transaction_status,
    payment_type: "bank_transfer",
    signature_key: midtransSignature(orderId, status_code, gross_amount, SERVER_KEY),
    ...extra,
  };
};

async function pendingOrder(qty = 2, expiresInMinutes = 15) {
  const ev = await createEventWithCategory({ quota: 5 });
  const cust = await createCustomer();
  const id = await insertPendingOrder(cust.id, ev.eventId, ev.categoryId, qty, expiresInMinutes);
  return { ...ev, cust, id };
}

async function payRef(o: Awaited<ReturnType<typeof pendingOrder>>) {
  const res = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
  expect(res.status).toBe(200);
  const [row] = await sql<{ payment_ref: string }[]>`SELECT payment_ref FROM orders WHERE id = ${o.id}`;
  return row.payment_ref;
}

describe("POST /orders/:id/pay", () => {
  test("membuat transaksi Snap (gross_amount = total, expiry = sisa waktu order); panggilan ulang memakai transaksi yang sama", async () => {
    const o = await pendingOrder(2, 15);
    const a = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    const b = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(a.status).toBe(200);
    expect(a.body.token).toStartWith("tok-");
    expect(a.body.redirect_url).toContain("sandbox");
    expect(a.body.details.kind).toBe("snap");
    // refresh / klik ganda tidak membuat transaksi kedua
    expect(snapCalls).toHaveLength(1);
    expect(b.status).toBe(200);
    expect(b.body.ref).toBe(a.body.ref);
    expect(snapCalls[0].grossAmount).toBe(200000);
    expect(snapCalls[0].expiryMinutes).toBeGreaterThanOrEqual(13);
    expect(snapCalls[0].expiryMinutes).toBeLessThanOrEqual(15);
    expect(snapCalls[0].finishUrl).toEndWith(`/orders/${o.id}/pay`);
  });

  test("dua klik bersamaan tetap satu transaksi (row lock)", async () => {
    const o = await pendingOrder(1);
    const [a, b] = await Promise.all([
      call("POST", `/orders/${o.id}/pay`, o.cust.token),
      call("POST", `/orders/${o.id}/pay`, o.cust.token),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.ref).toBe(b.body.ref);
    expect(snapCalls).toHaveLength(1);
  });

  test("QRIS lewat Core API: QR asli dari Midtrans disimpan dan dikembalikan lagi tanpa charge kedua", async () => {
    const o = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'qris' WHERE id = ${o.id}`;
    const a = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(a.status).toBe(200);
    expect(a.body.details).toMatchObject({ kind: "core", channel: "qris", transaction_id: `trx-${a.body.ref}` });
    expect(a.body.details.qr_string).toStartWith("000201");
    expect(a.body.token).toBeUndefined();
    expect(chargeCalls).toHaveLength(1);
    expect(chargeCalls[0]).toMatchObject({ channel: "qris", grossAmount: 100000 });
    expect(snapCalls).toHaveLength(0);

    const d = await call("GET", `/orders/${o.id}/payment`, o.cust.token);
    expect(d.status).toBe(200);
    expect(d.body.status).toBe("pending_payment");
    expect(d.body.details.qr_string).toBe(a.body.details.qr_string);
    await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(chargeCalls).toHaveLength(1);
  });

  test("BCA VA dan GoPay lewat Core API: nomor VA / deeplink dari respons Midtrans", async () => {
    const va = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'bca_va' WHERE id = ${va.id}`;
    const a = await call("POST", `/orders/${va.id}/pay`, va.cust.token);
    expect(a.body.details).toMatchObject({ kind: "core", channel: "bca_va", va_number: "12345678901", bank: "bca" });

    const gp = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'gopay' WHERE id = ${gp.id}`;
    const b = await call("POST", `/orders/${gp.id}/pay`, gp.cust.token);
    expect(b.body.details).toMatchObject({ kind: "core", channel: "gopay" });
    expect(b.body.details.deeplink_url).toContain("gopay");
    expect(chargeCalls.find((c) => c.channel === "gopay")?.callbackUrl).toEndWith(`/orders/${gp.id}/pay`);
  });

  test("akun tanpa akses Core API (403) -> Snap untuk kanal yang sama", async () => {
    const o = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'qris' WHERE id = ${o.id}`;
    chargeFails = 403;
    const a = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(a.status).toBe(200);
    expect(a.body.details.kind).toBe("snap");
    expect(snapCalls[0].enabledPayments).toEqual(["other_qris", "qris"]);
  });

  test("kartu kredit selalu Snap; galat Core API selain akses -> 502 tanpa menyimpan apa pun", async () => {
    const card = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'credit_card' WHERE id = ${card.id}`;
    const a = await call("POST", `/orders/${card.id}/pay`, card.cust.token);
    expect(a.body.details.kind).toBe("snap");
    expect(chargeCalls).toHaveLength(0);

    const o = await pendingOrder(1);
    await sql`UPDATE orders SET payment_channel = 'bca_va' WHERE id = ${o.id}`;
    chargeFails = 500;
    const b = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(b.status).toBe(502);
    expect(b.body.error.code).toBe("PAYMENT_GATEWAY_ERROR");
    const [row] = await sql<{ payment_ref: string | null; payment_details: unknown }[]>`SELECT payment_ref, payment_details FROM orders WHERE id = ${o.id}`;
    expect(row).toEqual({ payment_ref: null, payment_details: null });
  });

  test("GET /orders/:id/payment: order orang lain 404, belum ada transaksi -> details null", async () => {
    const o = await pendingOrder(1);
    const other = await createCustomer();
    expect((await call("GET", `/orders/${o.id}/payment`, other.token)).status).toBe(404);
    const d = await call("GET", `/orders/${o.id}/payment`, o.cust.token);
    expect(d.body).toMatchObject({ status: "pending_payment", details: null });
  });

  test("tolak order yang sudah expired", async () => {
    const o = await pendingOrder(1, -1);
    const res = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORDER_EXPIRED");
    expect(snapCalls).toHaveLength(0);
  });

  test("tolak order yang bukan pending", async () => {
    const o = await pendingOrder(1);
    await sql`UPDATE orders SET status = 'paid', paid_at = now() WHERE id = ${o.id}`;
    const res = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORDER_NOT_PENDING");
  });

  test("order milik customer lain -> 404", async () => {
    const o = await pendingOrder(1);
    const other = await createCustomer();
    const res = await call("POST", `/orders/${o.id}/pay`, other.token);
    expect(res.status).toBe(404);
  });

  test("tanpa MIDTRANS_SERVER_KEY -> 503 PAYMENT_NOT_CONFIGURED", async () => {
    const o = await pendingOrder(1);
    delete process.env.MIDTRANS_SERVER_KEY;
    const res = await call("POST", `/orders/${o.id}/pay`, o.cust.token);
    process.env.MIDTRANS_SERVER_KEY = SERVER_KEY;
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("PAYMENT_NOT_CONFIGURED");
  });
});

describe("POST /payments/midtrans/notification", () => {
  test("signature tidak valid ditolak dan order tidak berubah", async () => {
    const o = await pendingOrder(2);
    const ref = await payRef(o);
    const res = await call("POST", "/payments/midtrans/notification", undefined, {
      ...notif(ref, "settlement"),
      signature_key: "0".repeat(128),
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("INVALID_SIGNATURE");
    expect(await orderStatus(o.id)).toBe("pending_payment");
  });

  test("settlement -> paid, paid_at terisi, sold naik, tiket terbit (sama seperti approve EO)", async () => {
    const o = await pendingOrder(2);
    const ref = await payRef(o);
    const res = await call("POST", "/payments/midtrans/notification", undefined, notif(ref, "settlement"));
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("paid");
    const [order] = await sql`SELECT status, paid_at, payment_ref, payment_type FROM orders WHERE id = ${o.id}`;
    expect(order.status).toBe("paid");
    expect(order.paid_at).not.toBeNull();
    expect(order.payment_ref).toBe(ref);
    expect(order.payment_type).toBe("bank_transfer");
    const [cat] = await sql`SELECT sold FROM ticket_categories WHERE id = ${o.categoryId}`;
    expect(Number(cat.sold)).toBe(2);
    const [t] = await sql`SELECT COUNT(*)::int AS n FROM tickets WHERE order_id = ${o.id}`;
    expect(t.n).toBe(2);
  });

  test("notifikasi ganda idempoten: tiket tidak terbit dua kali", async () => {
    const o = await pendingOrder(2);
    const ref = await payRef(o);
    const body = notif(ref, "settlement");
    await call("POST", "/payments/midtrans/notification", undefined, body);
    const again = await call("POST", "/payments/midtrans/notification", undefined, body);
    const capture = await call("POST", "/payments/midtrans/notification", undefined, notif(ref, "capture", { fraud_status: "accept" }));
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe("paid");
    expect(capture.body.outcome).toBe("paid");
    const [cat] = await sql`SELECT sold FROM ticket_categories WHERE id = ${o.categoryId}`;
    expect(Number(cat.sold)).toBe(2);
    const [t] = await sql`SELECT COUNT(*)::int AS n FROM tickets WHERE order_id = ${o.id}`;
    expect(t.n).toBe(2);
  });

  test("capture dengan fraud_status challenge tetap pending", async () => {
    const o = await pendingOrder(1);
    const ref = await payRef(o);
    const res = await call("POST", "/payments/midtrans/notification", undefined, notif(ref, "capture", { fraud_status: "challenge" }));
    expect(res.body.outcome).toBe("pending");
    expect(await orderStatus(o.id)).toBe("pending_payment");
  });

  test("expire -> order expired dan kuota lepas", async () => {
    const o = await pendingOrder(3);
    const ref = await payRef(o);
    const before = await call("GET", `/concerts/${o.eventId}`);
    const remaining = (b: any) => b.ticket_categories.find((c: any) => c.id === o.categoryId).remaining;
    expect(remaining(before.body)).toBe(2);
    const res = await call("POST", "/payments/midtrans/notification", undefined, notif(ref, "expire"));
    expect(res.body.outcome).toBe("expired");
    expect(await orderStatus(o.id)).toBe("expired");
    const after = await call("GET", `/concerts/${o.eventId}`);
    expect(remaining(after.body)).toBe(5);
    // settlement yang datang terlambat: kuota masih ada -> order diambil ulang & lunas (lihat late-payment.test.ts)
    const late = await call("POST", "/payments/midtrans/notification", undefined, notif(ref, "settlement"));
    expect(late.body.outcome).toBe("paid");
    expect(await orderStatus(o.id)).toBe("paid");
  });

  test("cancel/deny dari percobaan lama tidak membatalkan percobaan baru", async () => {
    const o = await pendingOrder(1);
    const oldRef = await payRef(o);
    // percobaan yang lebih baru (mis. data sebelum migration 017 yang membuat transaksi baru per klik)
    await sql`UPDATE orders SET payment_ref = ${`WAVY-${o.id}-newer`}, payment_details = NULL WHERE id = ${o.id}`;
    const res = await call("POST", "/payments/midtrans/notification", undefined, notif(oldRef, "cancel"));
    expect(res.body.outcome).toBe("pending");
    expect(await orderStatus(o.id)).toBe("pending_payment");
  });
});

describe("GET /orders/:id/payment-status", () => {
  test("cek status ke Midtrans lalu lunasi order (tanpa webhook)", async () => {
    const o = await pendingOrder(1);
    const ref = await payRef(o);
    statusReply = { ...notif(ref, "settlement") };
    const res = await call("GET", `/orders/${o.id}/payment-status`, o.cust.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "paid", outcome: "paid" });
    const [t] = await sql`SELECT COUNT(*)::int AS n FROM tickets WHERE order_id = ${o.id}`;
    expect(t.n).toBe(1);
  });

  test("transaksi belum ada di Midtrans -> tetap pending", async () => {
    const o = await pendingOrder(1);
    await payRef(o);
    statusReply = null;
    const res = await call("GET", `/orders/${o.id}/payment-status`, o.cust.token);
    expect(res.body).toEqual({ status: "pending_payment", outcome: "pending" });
  });

  test("status expire dari Midtrans -> order expired", async () => {
    const o = await pendingOrder(1);
    const ref = await payRef(o);
    statusReply = { ...notif(ref, "expire") };
    const res = await call("GET", `/orders/${o.id}/payment-status`, o.cust.token);
    expect(res.body.status).toBe("expired");
  });
});
