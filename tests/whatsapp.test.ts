import { afterEach, describe, expect, test } from "bun:test";
import { call, createAdmin, createCustomer, createEventWithCategory, orderBody, sql } from "./helpers";
import { flushWhatsApp, whatsappQueue } from "../src/modules/notification/whatsapp.service";
import { fonnteProvider, logProvider, whatsapp, type WhatsAppProvider } from "../src/modules/notification/whatsapp.provider";

const original = whatsapp.provider;
let sent: { to: string; message: string }[] = [];
let failWith: string | null = null;

// provider palsu: mencatat pesan, bisa dibuat gagal / melempar
const fake: WhatsAppProvider = {
  name: "fonnte",
  async sendWhatsApp(to, message) {
    if (failWith === "throw") throw new Error("gateway down");
    if (failWith) return { ok: false, error: failWith };
    sent.push({ to, message });
    return { ok: true, ref: "msg-1" };
  },
};
whatsapp.provider = () => fake;

afterEach(async () => {
  await flushWhatsApp();
  sent = [];
  failWith = null;
});

async function order(waConsent: "Ya" | "Tidak", qty = 2) {
  const ev = await createEventWithCategory({ quota: 10 });
  const cust = await createCustomer();
  const res = await call("POST", "/orders", cust.token, { ...orderBody(ev.eventId, ev.categoryId, qty), wa_consent: waConsent });
  expect(res.status).toBe(201);
  await flushWhatsApp(); // WA "order dibuat" terkirim sebelum dibayar (kalau sudah lunas duluan, pesan itu dilewati)
  return { ...ev, cust, id: res.body.id as number };
}

const logs = (orderId: number) =>
  sql<{ template: string; status: string; error: string; to_number: string; provider: string; message: string }[]>`
    SELECT template, status, error, to_number, provider, message FROM whatsapp_logs WHERE order_id = ${orderId} ORDER BY id
  `;

describe("WA otomatis", () => {
  test("order dibuat -> instruksi bayar + batas waktu; lunas -> ringkasan + link e-ticket + nama pemegang", async () => {
    const o = await order("Ya");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("6281234567890");
    expect(sent[0].message).toContain(`Pesanan *#${o.id}*`);
    expect(sent[0].message).toContain("Bayar sebelum");
    expect(sent[0].message).toContain(`/orders/${o.id}/pay`);

    expect((await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {})).status).toBe(200);
    await flushWhatsApp();
    expect(sent).toHaveLength(2);
    expect(sent[1].message).toContain("sudah kami terima");
    expect(sent[1].message).toContain("1. Pemegang 1");
    expect(sent[1].message).toContain("2. Pemegang 2");
    expect(sent[1].message).toContain(`/orders/${o.id}`);
    expect(sent[1].message).not.toMatch(/\d{16}/); // tanpa NIK
    expect((await logs(o.id)).map((l) => [l.template, l.status])).toEqual([
      ["order_created", "sent"],
      ["order_paid", "sent"],
    ]);
  });

  test("order sudah lunas sebelum antrean jalan -> instruksi bayar dilewati", async () => {
    const ev = await createEventWithCategory({ quota: 10 });
    const cust = await createCustomer();
    // tahan antrean sampai order sudah lunas, supaya urutannya pasti (bukan balapan dengan setTimeout antrean)
    let release!: () => void;
    whatsappQueue.gate = new Promise<void>((r) => (release = r));
    try {
      const res = await call("POST", "/orders", cust.token, { ...orderBody(ev.eventId, ev.categoryId), wa_consent: "Ya" });
      expect(res.status).toBe(201);
      expect((await call("POST", `/payments/${res.body.id}/simulate`, cust.token, {})).status).toBe(200);
      release();
      await flushWhatsApp();
      expect((await logs(res.body.id)).map((l) => l.template)).toEqual(["order_paid"]);
    } finally {
      release();
      whatsappQueue.gate = null;
    }
  });

  test("customer memilih Tidak -> tidak ada WA otomatis", async () => {
    const o = await order("Tidak");
    await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    await flushWhatsApp();
    expect(sent).toHaveLength(0);
    expect(await logs(o.id)).toHaveLength(0);
  });

  test("WA pesanan dimatikan di Pengaturan -> tidak ada WA otomatis walau checkout Ya; kirim ulang manual tetap bisa", async () => {
    const ev = await createEventWithCategory({ quota: 10 });
    const cust = await createCustomer();
    expect((await call("PATCH", "/me/preferences", cust.token, { notify_wa_orders: false })).status).toBe(200);
    const res = await call("POST", "/orders", cust.token, { ...orderBody(ev.eventId, ev.categoryId, 1), wa_consent: "Ya" });
    expect(res.status).toBe(201);
    await call("POST", `/payments/${res.body.id}/simulate`, cust.token, {});
    await flushWhatsApp();
    expect(sent).toHaveLength(0);
    expect(await logs(res.body.id)).toHaveLength(0);
    const resend = await call("POST", `/orders/${res.body.id}/whatsapp/resend`, cust.token, {});
    expect(resend.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("WA pesanan dinyalakan sendiri di Pengaturan tetap butuh Ya di checkout order itu", async () => {
    const ev = await createEventWithCategory({ quota: 10 });
    const cust = await createCustomer();
    expect((await call("PATCH", "/me/preferences", cust.token, { notify_wa_orders: true })).status).toBe(200);
    const res = await call("POST", "/orders", cust.token, { ...orderBody(ev.eventId, ev.categoryId, 1), wa_consent: "Tidak" });
    expect(res.status).toBe(201);
    await call("POST", `/payments/${res.body.id}/simulate`, cust.token, {});
    await flushWhatsApp();
    expect(sent).toHaveLength(0);
  });

  test("gateway gagal / melempar -> order & pembayaran tetap sukses, status failed + error dicatat", async () => {
    failWith = "device disconnected";
    const o = await order("Ya");
    failWith = "throw";
    const pay = await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    expect(pay.status).toBe(200);
    await flushWhatsApp();
    const [{ status }] = await sql`SELECT status FROM orders WHERE id = ${o.id}`;
    expect(status).toBe("paid");
    const rows = await logs(o.id);
    expect(rows.map((r) => [r.template, r.status])).toEqual([
      ["order_created", "failed"],
      ["order_paid", "failed"],
    ]);
    expect(rows[0].error).toBe("device disconnected");
    expect(rows[1].error).toContain("gateway down");
  });

  test("verifikasi manual EO/admin juga mengirim WA lunas (lewat markOrderPaid)", async () => {
    const o = await order("Ya", 1);
    const admin = await createAdmin();
    await call("POST", `/admin/orders/${o.id}/verify`, admin.token, { approve: true });
    await flushWhatsApp();
    expect((await logs(o.id)).map((l) => l.template)).toEqual(["order_created", "order_paid"]);
  });
});

describe("POST /orders/:id/whatsapp/resend", () => {
  test("hanya order lunas milik sendiri; rate limit 3x per 10 menit", async () => {
    const o = await order("Tidak", 1);
    expect((await call("POST", `/orders/${o.id}/whatsapp/resend`, o.cust.token)).body.error.code).toBe("ORDER_NOT_PAID");
    await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    const other = await createCustomer();
    expect((await call("POST", `/orders/${o.id}/whatsapp/resend`, other.token)).status).toBe(404);

    for (let i = 0; i < 3; i++) {
      const res = await call("POST", `/orders/${o.id}/whatsapp/resend`, o.cust.token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ template: "ticket_resend", status: "sent" });
    }
    const limited = await call("POST", `/orders/${o.id}/whatsapp/resend`, o.cust.token);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(sent).toHaveLength(3);
    expect(sent[0].message).toContain("Berikut e-ticket");

    const detail = await call("GET", `/orders/${o.id}`, o.cust.token);
    expect(detail.body.whatsapp_last).toMatchObject({ template: "ticket_resend", status: "sent" });
  });

  test("nomor tidak valid (order lama) -> failed, tidak memanggil gateway", async () => {
    const o = await order("Tidak", 1);
    await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {});
    await sql`UPDATE orders SET phone = '0812' WHERE id = ${o.id}`;
    const res = await call("POST", `/orders/${o.id}/whatsapp/resend`, o.cust.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "failed", error: "invalid WhatsApp number" });
    expect(sent).toHaveLength(0);
  });
});

describe("provider", () => {
  test("log: selalu ok tanpa jaringan", async () => {
    expect(await logProvider.sendWhatsApp("6281234567890", "halo")).toEqual({ ok: true, ref: null });
  });

  test("fonnte: kirim token di header & target/message, status false = gagal", async () => {
    let seen: { auth: string | null; target: unknown } | null = null;
    const okFetch = (async (_url: string, init: RequestInit) => {
      seen = { auth: new Headers(init.headers).get("Authorization"), target: (init.body as FormData).get("target") };
      return new Response(JSON.stringify({ status: true, id: ["123"] }));
    }) as unknown as typeof fetch;
    expect(await fonnteProvider("tok", okFetch).sendWhatsApp("6281234567890", "x")).toEqual({ ok: true, ref: "123" });
    expect(seen!).toEqual({ auth: "tok", target: "6281234567890" });

    const badFetch = (async () => new Response(JSON.stringify({ status: false, reason: "invalid token" }))) as unknown as typeof fetch;
    const res = await fonnteProvider("tok", badFetch).sendWhatsApp("6281234567890", "x");
    expect(res).toEqual({ ok: false, error: "fonnte 200: invalid token" });
  });

  test("tanpa WHATSAPP_PROVIDER / token kosong -> log", () => {
    const prev = process.env.WHATSAPP_PROVIDER;
    process.env.WHATSAPP_PROVIDER = "fonnte";
    delete process.env.FONNTE_TOKEN;
    expect(original().name).toBe("log");
    process.env.WHATSAPP_PROVIDER = prev;
  });
});
