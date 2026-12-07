import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { SendMailOptions } from "nodemailer";
import { call, createAdmin, createCustomer, createEventWithCategory, orderBody, orderStatus, sql } from "./helpers";
import { mailer, sendOrLog } from "../src/utils/email";
import { emailQueue, flushEmail } from "../src/modules/notification/email.service";
import { flushWhatsApp } from "../src/modules/notification/whatsapp.service";
import { runEventReminders } from "../src/modules/notification/reminder.service";
import { whatsapp, type WhatsAppProvider } from "../src/modules/notification/whatsapp.provider";
import { reminderTick } from "../src/jobs/reminder-job";

// Email pesanan (dibuat, lunas, refund) + pengingat event H-1 (WA / email).
// mailer.send & provider WA diganti versi palsu: tidak ada email / WA sungguhan yang keluar dari test.

let mails: SendMailOptions[] = [];
let mailFail: string | null = null;
let mailLogged = false;
let wa: { to: string; message: string }[] = [];

const stubMailer = mailer.send;
const stubProvider = whatsapp.provider;
const fakeWa: WhatsAppProvider = {
  name: "fonnte",
  async sendWhatsApp(to, message) {
    wa.push({ to, message });
    return { ok: true, ref: "wa-1" };
  },
};

beforeAll(() => {
  mailer.send = async (options) => {
    if (mailFail) throw new Error(mailFail);
    mails.push(options);
    return { logged: mailLogged };
  };
  whatsapp.provider = () => fakeWa;
});

afterAll(() => {
  mailer.send = stubMailer;
  whatsapp.provider = stubProvider;
});

afterEach(async () => {
  await flushEmail();
  await flushWhatsApp();
  mails = [];
  wa = [];
  mailFail = null;
  mailLogged = false;
  emailQueue.gate = null;
});

const emailLogs = (orderId: number) =>
  sql<{ template: string; status: string; error: string; to_email: string }[]>`
    SELECT template, status, error, to_email FROM email_logs WHERE order_id = ${orderId} ORDER BY id
  `;

async function order(qty = 1) {
  const ev = await createEventWithCategory({ quota: 10 });
  const cust = await createCustomer();
  const res = await call("POST", "/orders", cust.token, orderBody(ev.eventId, ev.categoryId, qty));
  expect(res.status).toBe(201);
  await flushEmail();
  return { ...ev, cust, id: res.body.id as number };
}

const pay = async (o: { id: number; cust: { token: string } }) => {
  expect((await call("POST", `/payments/${o.id}/simulate`, o.cust.token, {})).status).toBe(200);
  await flushEmail();
};

describe("email pesanan", () => {
  test("order dibuat -> instruksi bayar; lunas -> ringkasan + link e-ticket; semua tercatat sent", async () => {
    const o = await order(2);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("budi@test.local");
    expect(String(mails[0].subject)).toContain(`#${o.id}`);
    expect(String(mails[0].text)).toContain(`/orders/${o.id}/pay`);

    await pay(o);
    expect(mails).toHaveLength(2);
    expect(String(mails[1].text)).toContain(`/orders/${o.id}`);
    expect(String(mails[1].text)).toContain("Pemegang 2");
    expect(String(mails[1].text)).not.toMatch(/\d{16}/); // tanpa NIK
    expect((await emailLogs(o.id)).map((l) => [l.template, l.status])).toEqual([
      ["order_created", "sent"],
      ["order_paid", "sent"],
    ]);
  });

  test("preferensi email pesanan dimatikan -> tidak ada email & tidak ada log", async () => {
    const ev = await createEventWithCategory({ quota: 10 });
    const cust = await createCustomer();
    expect((await call("PATCH", "/me/preferences", cust.token, { notify_email_orders: false })).status).toBe(200);
    const res = await call("POST", "/orders", cust.token, orderBody(ev.eventId, ev.categoryId, 1));
    expect(res.status).toBe(201);
    await pay({ id: res.body.id, cust });
    expect(mails).toHaveLength(0);
    expect(await emailLogs(res.body.id)).toHaveLength(0);
    expect(await orderStatus(res.body.id)).toBe("paid");
  });

  test("SMTP gagal -> order & pembayaran tetap berhasil, kegagalan dicatat failed + error", async () => {
    mailFail = "connect ECONNREFUSED smtp:587";
    const o = await order();
    await pay(o);
    expect(await orderStatus(o.id)).toBe("paid");
    const [{ c }] = await sql<{ c: number }[]>`SELECT count(*)::int AS c FROM tickets WHERE order_id = ${o.id}`;
    expect(c).toBe(1);
    const logs = await emailLogs(o.id);
    expect(logs.map((l) => [l.template, l.status])).toEqual([
      ["order_created", "failed"],
      ["order_paid", "failed"],
    ]);
    expect(logs[0].error).toContain("ECONNREFUSED");
  });

  test("pelunasan di-rollback -> email lunas tidak terkirim", async () => {
    const o = await order();
    mails = [];
    // tahan antrean, lalu kembalikan status ke pending seolah transaksi pelunasan batal
    let release!: () => void;
    emailQueue.gate = new Promise<void>((r) => (release = r));
    const { queueOrderEmail } = await import("../src/modules/notification/email.service");
    queueOrderEmail(o.id, { template: "order_paid" });
    release();
    await flushEmail();
    expect(mails).toHaveLength(0);
    expect((await emailLogs(o.id)).map((l) => l.template)).toEqual(["order_created"]);
  });

  test("refund order lunas oleh admin -> email refund diproses dengan nominal", async () => {
    const o = await order();
    await pay(o);
    mails = [];
    const admin = await createAdmin();
    expect((await call("POST", `/backstage/orders/${o.id}/refund`, admin.token)).status).toBe(200);
    await flushEmail();
    expect(mails).toHaveLength(1);
    expect(String(mails[0].subject)).toContain("Refund");
    expect(String(mails[0].text)).toContain("Rp");
    expect((await emailLogs(o.id)).at(-1)).toMatchObject({ template: "refund_processed", status: "sent" });
  });

  test("refund pembayaran ditandai selesai -> email berisi pesan untuk customer", async () => {
    const o = await order();
    const [{ id: refundId }] = await sql<{ id: number }[]>`
      INSERT INTO payment_refunds (order_id, reason, payment_ref, amount) VALUES (${o.id}, 'duplicate', ${`ref-${o.id}`}, 75000)
      RETURNING id
    `;
    mails = [];
    const admin = await createAdmin();
    const done = await call("POST", `/backstage/refunds/${refundId}/handled`, admin.token, {
      internal_note: "transfer BCA",
      customer_message: "Dana dikembalikan ke rekening asal",
    });
    expect(done.status).toBe(200);
    await flushEmail();
    expect(mails).toHaveLength(1);
    expect(String(mails[0].text)).toContain("75.000");
    expect(String(mails[0].text)).toContain("Dana dikembalikan ke rekening asal");
    expect(String(mails[0].text)).not.toContain("transfer BCA"); // catatan internal tidak pernah ke customer
  });

  test("mode lokal (DEV_EMAIL_LOG): dicatat berstatus log", async () => {
    mailLogged = true;
    const o = await order();
    expect((await emailLogs(o.id)).map((l) => l.status)).toEqual(["log"]);
  });
});

describe("mailer tanpa SMTP", () => {
  const saved = { host: process.env.SMTP_HOST, dev: process.env.DEV_EMAIL_LOG };
  afterEach(() => {
    process.env.SMTP_HOST = saved.host;
    process.env.DEV_EMAIL_LOG = saved.dev;
    if (saved.host === undefined) delete process.env.SMTP_HOST;
    if (saved.dev === undefined) delete process.env.DEV_EMAIL_LOG;
  });
  const msg = { to: "a@test.local", subject: "Halo", text: "baris 1\nbaris 2" };

  test("SMTP_HOST kosong + DEV_EMAIL_LOG=true -> dicetak ke console, tidak dikirim", async () => {
    delete process.env.SMTP_HOST;
    process.env.DEV_EMAIL_LOG = "true";
    const warn = console.warn;
    const printed: string[] = [];
    console.warn = (...a: unknown[]) => void printed.push(a.join(" "));
    try {
      expect(await sendOrLog(msg)).toEqual({ logged: true });
    } finally {
      console.warn = warn;
    }
    expect(printed.join("\n")).toContain("[DEV_EMAIL_LOG]");
    expect(printed.join("\n")).toContain("baris 2");
  });

  test("SMTP_HOST kosong tanpa DEV_EMAIL_LOG -> error (pemanggil mencatat failed)", async () => {
    delete process.env.SMTP_HOST;
    delete process.env.DEV_EMAIL_LOG;
    expect(sendOrLog(msg)).rejects.toThrow("SMTP is not configured");
  });
});

describe("pengingat event H-1", () => {
  // event yang mulai `hours` jam lagi + satu customer pemilik tiket lunas (1 order, `qty` tiket)
  // waConsent: pilihan WA di checkout — menentukan default WA pengingat selama customer belum mengubahnya (016)
  async function paidTicket(hours: number, qty = 2, waConsent: "Ya" | "Tidak" = "Ya") {
    const ev = await createEventWithCategory({ quota: 10 });
    const cust = await createCustomer();
    await sql`UPDATE customers SET name = 'Rina', phone = '6281299990000' WHERE id = ${cust.id}`;
    const res = await call("POST", "/orders", cust.token, { ...orderBody(ev.eventId, ev.categoryId, qty), wa_consent: waConsent });
    expect(res.status).toBe(201);
    await pay({ id: res.body.id, cust });
    await sql`UPDATE events SET date = now() + make_interval(hours => ${hours}) WHERE id = ${ev.eventId}`;
    mails = [];
    return { ...ev, cust, orderId: res.body.id as number };
  }

  const reminders = async (eventId: number) => [
    ...(await sql<{ channel: string; status: string; attempts: number }[]>`
      SELECT channel, status, attempts FROM event_reminders WHERE event_id = ${eventId} ORDER BY channel
    `),
  ];
  const sentTo = (eventId: number) => ({
    wa: () => sql`SELECT 1 FROM whatsapp_logs WHERE event_id = ${eventId} AND template = 'event_reminder'`,
    email: () => sql`SELECT 1 FROM email_logs WHERE event_id = ${eventId} AND template = 'event_reminder'`,
  });

  test("WA + email terkirim sekali; job dijalankan berulang (termasuk bersamaan) tidak mengirim dobel", async () => {
    const e = await paidTicket(12);
    await runEventReminders();
    await Promise.all([runEventReminders(), runEventReminders()]);
    await reminderTick();

    const mine = wa.filter((w) => w.message.includes("Konser Test") && w.to === "6281299990000");
    expect(mine).toHaveLength(1);
    expect(mine[0].message).toContain("2 tiket");
    expect(mine[0].message).toContain("/tickets");
    const email = mails.filter((m) => String(m.to).startsWith("cust-") && String(m.subject).startsWith("Besok:"));
    expect(email.length).toBeGreaterThanOrEqual(1);
    expect((await sentTo(e.eventId).wa()).length).toBe(1);
    expect((await sentTo(e.eventId).email()).length).toBe(1);
    expect(await reminders(e.eventId)).toEqual([
      { channel: "email", status: "sent", attempts: 1 },
      { channel: "whatsapp", status: "sent", attempts: 1 },
    ]);
  });

  test("preferensi pengingat: WA mati -> hanya email; keduanya mati -> tidak ada apa pun", async () => {
    const a = await paidTicket(6);
    await sql`UPDATE customers SET notify_wa_reminders = false WHERE id = ${a.cust.id}`;
    const b = await paidTicket(6);
    expect((await call("PATCH", "/me/preferences", b.cust.token, { notify_wa_reminders: false, notify_email_reminders: false })).status).toBe(200);
    await runEventReminders();
    expect((await reminders(a.eventId)).map((r) => r.channel)).toEqual(["email"]);
    expect((await sentTo(a.eventId).wa()).length).toBe(0);
    expect(await reminders(b.eventId)).toEqual([]);
    expect((await sentTo(b.eventId).wa()).length).toBe(0);
    expect((await sentTo(b.eventId).email()).length).toBe(0);
  });

  test("WA pengingat default: belum pernah setuju WA -> hanya email; toggle dinyalakan sendiri -> WA ikut; dimatikan walau setuju -> tanpa WA", async () => {
    const never = await paidTicket(4, 1, "Tidak");
    const optedIn = await paidTicket(4, 1, "Tidak");
    expect((await call("PATCH", "/me/preferences", optedIn.cust.token, { notify_wa_reminders: true })).status).toBe(200);
    const optedOut = await paidTicket(4, 1, "Ya");
    expect((await call("PATCH", "/me/preferences", optedOut.cust.token, { notify_wa_reminders: false })).status).toBe(200);
    // pernah setuju di checkout lain (event berbeda) -> default nyala untuk event ini juga
    const elsewhere = await paidTicket(4, 1, "Tidak");
    const ev2 = await createEventWithCategory({ quota: 10 });
    const yes = await call("POST", "/orders", elsewhere.cust.token, { ...orderBody(ev2.eventId, ev2.categoryId), wa_consent: "Ya" });
    expect(yes.status).toBe(201);
    await runEventReminders();
    const channels = async (e: { eventId: number }) => (await reminders(e.eventId)).map((r) => r.channel);
    expect(await channels(never)).toEqual(["email"]);
    expect((await sentTo(never.eventId).wa()).length).toBe(0);
    expect(await channels(optedIn)).toEqual(["email", "whatsapp"]);
    expect((await sentTo(optedIn.eventId).wa()).length).toBe(1);
    expect(await channels(optedOut)).toEqual(["email"]);
    expect(await channels(elsewhere)).toEqual(["email", "whatsapp"]);
  });

  test("di luar jendela 24 jam, event lewat, draft, tiket sudah dipindai, order refund -> tidak diingatkan", async () => {
    const far = await paidTicket(48);
    const past = await paidTicket(-2);
    const draft = await paidTicket(5);
    await sql`UPDATE events SET status = 'draft' WHERE id = ${draft.eventId}`;
    const scanned = await paidTicket(5, 1);
    await sql`UPDATE tickets SET is_scanned = true, scanned_at = now() WHERE order_id = ${scanned.orderId}`;
    const refunded = await paidTicket(5);
    await sql`UPDATE orders SET status = 'refunded' WHERE id = ${refunded.orderId}`;
    await runEventReminders();
    for (const e of [far, past, draft, scanned, refunded]) expect(await reminders(e.eventId)).toEqual([]);
  });

  test("gagal kirim dicoba lagi di putaran berikutnya (maks 3x), lalu berhenti", async () => {
    const e = await paidTicket(3);
    await sql`UPDATE customers SET notify_wa_reminders = false WHERE id = ${e.cust.id}`;
    mailFail = "smtp down";
    await runEventReminders();
    expect(await reminders(e.eventId)).toEqual([{ channel: "email", status: "failed", attempts: 1 }]);
    await runEventReminders();
    await runEventReminders();
    await runEventReminders(); // percobaan ke-4 tidak diambil
    expect(await reminders(e.eventId)).toEqual([{ channel: "email", status: "failed", attempts: 3 }]);
    expect((await sentTo(e.eventId).email()).length).toBe(3);

    mailFail = null;
    const f = await paidTicket(3);
    mailFail = "smtp down";
    await sql`UPDATE customers SET notify_wa_reminders = false WHERE id = ${f.cust.id}`;
    await runEventReminders();
    mailFail = null;
    await runEventReminders();
    expect(await reminders(f.eventId)).toEqual([{ channel: "email", status: "sent", attempts: 2 }]);
    await runEventReminders();
    expect(await reminders(f.eventId)).toEqual([{ channel: "email", status: "sent", attempts: 2 }]);
  });

  test("tiket ditransfer -> pengingat ke pemilik baru", async () => {
    const e = await paidTicket(8, 1);
    const other = await createCustomer();
    await sql`UPDATE customers SET notify_wa_reminders = false WHERE id = ${other.id}`;
    await sql`UPDATE tickets SET owner_id = ${other.id} WHERE order_id = ${e.orderId}`;
    await runEventReminders();
    const rows = await sql<{ customer_id: number }[]>`SELECT customer_id FROM event_reminders WHERE event_id = ${e.eventId}`;
    expect(rows.map((r) => Number(r.customer_id))).toEqual([other.id]);
  });
});
