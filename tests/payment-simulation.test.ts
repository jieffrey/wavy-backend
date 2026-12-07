import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, orderStatus, sql } from "./helpers";
import { createPaymentRoutes } from "../src/modules/payment/payment.routes";
import { markOrderPaid } from "../src/utils/order-payment";

// PAYMENT_MODE tidak di-set di test = simulation (default), jadi route simulasi terdaftar di app.

async function pendingOrder(qty = 2, expiresInMinutes = 15) {
  const ev = await createEventWithCategory({ quota: 5 });
  const cust = await createCustomer();
  const id = await insertPendingOrder(cust.id, ev.eventId, ev.categoryId, qty, expiresInMinutes);
  return { ...ev, cust, id };
}

const counts = async (o: { id: number; categoryId: number; cust: { id: number } }) => {
  const [{ tickets }] = await sql<{ tickets: number }[]>`SELECT COUNT(*)::int AS tickets FROM tickets WHERE order_id = ${o.id}`;
  const [{ sold }] = await sql<{ sold: number }[]>`SELECT sold FROM ticket_categories WHERE id = ${o.categoryId}`;
  const [{ notifs }] = await sql<{ notifs: number }[]>`SELECT COUNT(*)::int AS notifs FROM notifications WHERE customer_id = ${o.cust.id}`;
  return { tickets, sold, notifs };
};

describe("GET /payments/config", () => {
  test("publik, memberi tahu mode pembayaran aktif", async () => {
    const res = await call("GET", "/payments/config");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: "simulation", order_expiry_minutes: 15 });
    // biaya pembeli & kanal Midtrans (migration 013) ikut dikirim untuk halaman checkout
    expect(res.body.fees).toEqual({ platform_fee_percent: expect.any(Number), protection_fee_per_ticket: expect.any(Number), protection_packages: expect.any(Array) });
    expect(res.body.payment_channels).toEqual(expect.arrayContaining(["qris", "gopay", "bca_va"]));
  });
});

describe("POST /payments/:orderId/simulate", () => {
  test("lunas: status paid, metode tersimpan, tiket terbit, kuota sold naik, notifikasi in-app", async () => {
    const o = await pendingOrder(2);
    const res = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, { method: "qris" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: o.id, status: "paid" });
    const [order] = await sql`SELECT status, paid_at, payment_method, payment_type, payment_ref FROM orders WHERE id = ${o.id}`;
    expect(order.status).toBe("paid");
    expect(order.paid_at).not.toBeNull();
    expect(order.payment_method).toBe("simulation");
    expect(order.payment_type).toBe("qris");
    expect(order.payment_ref).toBeNull();
    expect(await counts(o)).toEqual({ tickets: 2, sold: 2, notifs: 1 });
  });

  test("bayar dua kali -> 409 ORDER_ALREADY_PAID, tiket & kuota tidak berubah", async () => {
    const o = await pendingOrder(2);
    await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    const again = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ORDER_ALREADY_PAID");
    expect(await counts(o)).toEqual({ tickets: 2, sold: 2, notifs: 1 });
  });

  test("klik bersamaan hanya menerbitkan tiket sekali", async () => {
    const o = await pendingOrder(3);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => call("POST", `/payments/${o.id}/simulate`, o.cust.token, {}))
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await counts(o)).toEqual({ tickets: 3, sold: 3, notifs: 1 });
  });

  test("order expired -> 409 ORDER_EXPIRED dan status jadi expired", async () => {
    const o = await pendingOrder(1, -1);
    const res = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORDER_EXPIRED");
    expect(await orderStatus(o.id)).toBe("expired");
    expect((await counts(o)).tickets).toBe(0);
  });

  test("order dibatalkan -> 409 ORDER_NOT_PENDING", async () => {
    const o = await pendingOrder(1);
    await sql`UPDATE orders SET status = 'cancelled' WHERE id = ${o.id}`;
    const res = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORDER_NOT_PENDING");
  });

  test("order milik customer lain -> 404, tanpa token -> 401", async () => {
    const o = await pendingOrder(1);
    const other = await createCustomer();
    expect((await call("POST", `/payments/${o.id}/simulate`, other.token, {})).status).toBe(404);
    expect((await call("POST", `/payments/${o.id}/simulate`, undefined, {})).status).toBe(401);
    expect((await call("POST", `/payments/abc/simulate`, o.cust.token, {})).status).toBe(404);
    expect(await orderStatus(o.id)).toBe("pending_payment");
  });

  test("metode tidak dikenal -> 400 VALIDATION_ERROR", async () => {
    const o = await pendingOrder(1);
    const res = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, { method: "bitcoin" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  test("mode midtrans: route simulasi tidak terdaftar", async () => {
    const o = await pendingOrder(1);
    const app = new Hono().route("/api/v1", createPaymentRoutes("midtrans"));
    const res = await app.fetch(
      new Request(`http://wavy.test/api/v1/payments/${o.id}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${o.cust.token}` },
        body: "{}",
      })
    );
    expect(res.status).toBe(404);
    expect(await orderStatus(o.id)).toBe("pending_payment");
  });
});

describe("markOrderPaid (satu jalur pelunasan)", () => {
  test("idempoten: panggilan kedua mengembalikan false dan tidak menerbitkan tiket lagi", async () => {
    const o = await pendingOrder(2);
    const run = () =>
      sql.begin(async (tx) => {
        const [order] = await tx<any[]>`SELECT * FROM orders WHERE id = ${o.id} FOR UPDATE`;
        return markOrderPaid(tx, order, { method: "manual" });
      });
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    expect(await counts(o)).toEqual({ tickets: 2, sold: 2, notifs: 1 });
  });

  test("verifikasi manual EO/admin memakai jalur yang sama (payment_method manual)", async () => {
    const o = await pendingOrder(1);
    const admin = await createAdmin();
    const res = await call("POST", `/admin/orders/${o.id}/verify`, admin.token, { approve: true });
    expect(res.status).toBe(200);
    const [order] = await sql`SELECT status, payment_method FROM orders WHERE id = ${o.id}`;
    expect(order).toEqual({ status: "paid", payment_method: "manual" });
    expect(await counts(o)).toEqual({ tickets: 1, sold: 1, notifs: 1 });
  });
});
