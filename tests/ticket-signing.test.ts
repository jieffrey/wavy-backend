import { describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { generateSigningKey, newTicketCode, signQr, verifyQr } from "../src/utils/ticket-signing";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, sql } from "./helpers";

describe("QR Ed25519", () => {
  test("format WV1, payload {k,t,e}, bisa diverifikasi dengan public key dari endpoint publik", async () => {
    const code = newTicketCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
    const qr = signQr(code, 42);
    const [head, payload, sig] = qr.split(".");
    expect(head).toBe("WV1");
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({ k: "test", t: code, e: 42 });

    const res = await call("GET", "/tickets/public-key");
    expect(res.status).toBe(200);
    const [key] = res.body.keys;
    expect(key).toMatchObject({ kid: "test", alg: "Ed25519" });
    expect(Buffer.from(key.public_key, "base64url")).toHaveLength(32);
    // verifikasi mandiri seperti di HP (hanya public key)
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.public_key }, format: "jwk" });
    expect(verify(null, Buffer.from(`${head}.${payload}`), pub, Buffer.from(sig, "base64url"))).toBe(true);
    expect(verifyQr(qr)).toEqual({ ok: true, payload: { k: "test", t: code, e: 42 } });
  });

  test("payload diubah / kid tak dikenal / bukan WV1 -> ditolak", () => {
    const qr = signQr(newTicketCode(), 1);
    const [h, , s] = qr.split(".");
    const other = Buffer.from(JSON.stringify({ k: "test", t: newTicketCode(), e: 1 })).toString("base64url");
    expect(verifyQr(`${h}.${other}.${s}`)).toEqual({ ok: false, reason: "signature" });
    const unknown = Buffer.from(JSON.stringify({ k: "lain", t: "X", e: 1 })).toString("base64url");
    expect(verifyQr(`${h}.${unknown}.${s}`)).toEqual({ ok: false, reason: "unknown_key" });
    expect(verifyQr("eyJhbGciOiJIUzI1NiJ9.e30.x")).toEqual({ ok: false, reason: "format" });
  });

  test("rotasi: QR dari kunci lama tetap sah bila public key lama ada di TICKET_PUBLIC_KEYS_EXTRA", () => {
    const prev = { key: process.env.TICKET_SIGNING_KEY, kid: process.env.TICKET_SIGNING_KID };
    const old = generateSigningKey();
    process.env.TICKET_SIGNING_KEY = old.TICKET_SIGNING_KEY;
    process.env.TICKET_SIGNING_KID = "lama";
    const oldQr = signQr(newTicketCode(), 7);
    process.env.TICKET_SIGNING_KEY = prev.key;
    process.env.TICKET_SIGNING_KID = prev.kid;
    expect(verifyQr(oldQr)).toEqual({ ok: false, reason: "unknown_key" });
    process.env.TICKET_PUBLIC_KEYS_EXTRA = `lama=${old.public_key}`;
    try {
      expect(verifyQr(oldQr).ok).toBe(true);
    } finally {
      delete process.env.TICKET_PUBLIC_KEYS_EXTRA;
    }
  });

  test("tiket hasil verifikasi order: kode + QR Ed25519; dompet pelanggan berisi code", async () => {
    const ev = await createEventWithCategory();
    const customer = await createCustomer();
    const orderId = await insertPendingOrder(customer.id, ev.eventId, ev.categoryId, 2, 10);
    const admin = await createAdmin();
    expect((await call("POST", `/admin/orders/${orderId}/verify`, admin.token, { approve: true })).status).toBe(200);
    const rows = await sql<{ code: string; qr_code: string }[]>`SELECT code, qr_code FROM tickets WHERE order_id = ${orderId}`;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(verifyQr(r.qr_code)).toMatchObject({ ok: true, payload: { t: r.code, e: ev.eventId } });
    const wallet = await call("GET", "/tickets", customer.token);
    expect(wallet.body.map((t: any) => t.code).sort()).toEqual(rows.map((r) => r.code).sort());
  });
});
