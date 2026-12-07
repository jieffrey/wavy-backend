import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { midtrans, MidtransError, type ChargeRequest, type SnapRequest } from "../src/modules/payment/midtrans.client";
import { orderFees } from "../src/utils/order-fees";
import { call, createCustomer, createEventWithCategory, orderBody, sql } from "./helpers";

// Biaya pembeli (migration 013): total_price tetap harga tiket x jumlah; platform_fee + protection_fee terpisah;
// Snap menagih jumlah ketiganya dan hanya membuka kanal yang dipilih customer.

const original = { ...midtrans };
let lastSnap: SnapRequest | null = null;
let lastCharge: ChargeRequest | null = null;
beforeAll(() => {
  // akun tanpa akses Core API (seperti sandbox Wavy saat ini): QRIS jatuh ke Snap dengan kanal yang sama
  midtrans.charge = async (req) => {
    lastCharge = req;
    throw new MidtransError("charge 403", 403);
  };
  process.env.MIDTRANS_SERVER_KEY = "SB-Mid-server-test-key";
  midtrans.createSnapTransaction = async (req) => {
    lastSnap = req;
    return { token: "tok", redirect_url: "https://example.test/snap" };
  };
});
afterAll(() => {
  Object.assign(midtrans, original);
  delete process.env.MIDTRANS_SERVER_KEY;
});
afterEach(() => {
  delete process.env.PLATFORM_FEE_PERCENT;
  delete process.env.PROTECTION_FEE_PER_TICKET;
  lastSnap = null;
  lastCharge = null;
});

describe("rumus biaya", () => {
  test("persen dibulatkan ke Rupiah, proteksi per tiket", () => {
    expect(orderFees(140000, 4, "pasti", { platform_fee_percent: 10.89, protection_fee_per_ticket: 5000, protection_packages: [{ id: "pasti", price_per_ticket: 5000 }] })).toEqual({
      platform_fee: 15246,
      protection_fee: 20000,
      grand_total: 175246,
    });
    expect(orderFees(140000, 4, null, { platform_fee_percent: 0, protection_fee_per_ticket: 5000, protection_packages: [{ id: "pasti", price_per_ticket: 5000 }] })).toEqual({
      platform_fee: 0,
      protection_fee: 0,
      grand_total: 140000,
    });
  });
});

describe("POST /orders + bayar", () => {
  test("biaya tersimpan terpisah, Snap menagih Grand Total dengan kanal terpilih", async () => {
    process.env.PLATFORM_FEE_PERCENT = "5";
    process.env.PROTECTION_FEE_PER_TICKET = "5000";
    const { eventId, categoryId } = await createEventWithCategory();
    const customer = await createCustomer();
    const res = await call("POST", "/orders", customer.token, {
      ...orderBody(eventId, categoryId, 2),
      protection: true,
      payment_channel: "qris",
    });
    expect(res.status).toBe(201);
    expect(res.body.grand_total).toBe(200000 + 10000 + 10000);
    const [row] = await sql<{ total_price: string; platform_fee: string; protection_fee: string; payment_channel: string }[]>`
      SELECT total_price, platform_fee, protection_fee, payment_channel FROM orders WHERE id = ${res.body.id}`;
    expect(Number(row.total_price)).toBe(200000);
    expect(Number(row.platform_fee)).toBe(10000);
    expect(Number(row.protection_fee)).toBe(10000);
    expect(row.payment_channel).toBe("qris");

    const pay = await call("POST", `/orders/${res.body.id}/pay`, customer.token);
    expect(pay.status).toBe(200);
    expect(lastCharge?.grossAmount).toBe(220000);
    expect(lastSnap?.grossAmount).toBe(220000);
    expect(lastSnap?.enabledPayments).toEqual(["other_qris", "qris"]);

    const detail = await call("GET", `/orders/${res.body.id}`, customer.token);
    expect(Number(detail.body.grand_total)).toBe(220000);
  });

  test("tanpa proteksi & kanal: hanya harga tiket, semua kanal Snap", async () => {
    const { eventId, categoryId } = await createEventWithCategory();
    const customer = await createCustomer();
    const res = await call("POST", "/orders", customer.token, orderBody(eventId, categoryId, 1));
    expect(res.status).toBe(201);
    await call("POST", `/orders/${res.body.id}/pay`, customer.token);
    expect(lastSnap?.grossAmount).toBe(100000);
    expect(lastSnap?.enabledPayments).toBeUndefined();
  });

  test("kanal tidak dikenal -> 400 field payment_channel", async () => {
    const { eventId, categoryId } = await createEventWithCategory();
    const customer = await createCustomer();
    const res = await call("POST", "/orders", customer.token, { ...orderBody(eventId, categoryId, 1), payment_channel: "bitcoin" });
    expect(res.status).toBe(400);
    expect(res.body.error.field).toBe("payment_channel");
  });

  test("GET /payments/config mengirim konfigurasi biaya & kanal", async () => {
    process.env.PLATFORM_FEE_PERCENT = "2.5";
    const res = await call("GET", "/payments/config");
    expect(res.body.fees).toEqual({
      platform_fee_percent: 2.5,
      protection_fee_per_ticket: 5000,
      protection_packages: [
        { id: "pasti", price_per_ticket: 5000 },
        { id: "aman", price_per_ticket: 10000 },
        { id: "tenang", price_per_ticket: 20000 },
      ],
    });
    expect(res.body.payment_channels).toContain("credit_card");
  });
});

describe("paket proteksi (migration 018)", () => {
  test("aman / tenang ditagih sesuai paket per tiket dan paketnya tercatat di order", async () => {
    for (const [pkg, price] of [["aman", 10000], ["tenang", 20000]] as const) {
      const { eventId, categoryId } = await createEventWithCategory();
      const customer = await createCustomer();
      const res = await call("POST", "/orders", customer.token, { ...orderBody(eventId, categoryId, 2), protection_package: pkg });
      expect(res.status).toBe(201);
      const [row] = await sql<{ protection_fee: string; protection_package: string }[]>`
        SELECT protection_fee, protection_package FROM orders WHERE id = ${res.body.id}`;
      expect(Number(row.protection_fee)).toBe(price * 2);
      expect(row.protection_package).toBe(pkg);
    }
  });

  test("protection: true tanpa paket (klien lama) = Paket Proteksi Pasti; tanpa proteksi = NULL", async () => {
    const { eventId, categoryId } = await createEventWithCategory();
    const customer = await createCustomer();
    const a = await call("POST", "/orders", customer.token, { ...orderBody(eventId, categoryId, 1), protection: true });
    const b = await call("POST", "/orders", customer.token, orderBody(eventId, categoryId, 1));
    const rows = await sql<{ id: number; protection_fee: string; protection_package: string | null }[]>`
      SELECT id, protection_fee, protection_package FROM orders WHERE id IN (${a.body.id}, ${b.body.id}) ORDER BY id`;
    expect(rows.map((r) => [Number(r.protection_fee), r.protection_package])).toEqual([[5000, "pasti"], [0, null]]);
  });

  test("paket tidak dikenal -> 400; proteksi dimatikan (PROTECTION_FEE_PER_TICKET=0) -> tanpa biaya & paket", async () => {
    const { eventId, categoryId } = await createEventWithCategory();
    const customer = await createCustomer();
    const bad = await call("POST", "/orders", customer.token, { ...orderBody(eventId, categoryId, 1), protection_package: "emas" });
    expect(bad.status).toBe(400);
    process.env.PROTECTION_FEE_PER_TICKET = "0";
    const off = await call("POST", "/orders", customer.token, { ...orderBody(eventId, categoryId, 1), protection_package: "tenang" });
    expect(off.status).toBe(201);
    const [row] = await sql<{ protection_fee: string; protection_package: string | null }[]>`
      SELECT protection_fee, protection_package FROM orders WHERE id = ${off.body.id}`;
    expect([Number(row.protection_fee), row.protection_package]).toEqual([0, null]);
  });
});
