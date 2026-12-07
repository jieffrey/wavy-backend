import { sql } from "../../db/client";
import { mailer } from "../../utils/email";
import { paymentMode } from "../../utils/payment-mode";
import type { OrderMessageData } from "./whatsapp.templates";
import { orderCreatedEmail, orderPaidEmail, refundProcessedEmail, type EmailContent } from "./email.templates";

// Email otomatis lewat SMTP yang sama dengan OTP (utils/email.ts). Aturan (sama dengan WhatsApp):
//   - pesanan (dibuat, lunas, refund) hanya bila customers.notify_email_orders menyala (Pengaturan, migration 014)
//   - tidak pernah melempar ke alur utama: hasil dicatat di email_logs (sent / failed + error / log = DEV_EMAIL_LOG)
//   - email "lunas" dijadwalkan di dalam transaksi pelunasan, tapi baru dikirim setelah order terlihat paid
//     dari koneksi lain (= transaksi sudah commit); rollback -> tidak ada email

export type EmailTemplate = "order_created" | "order_paid" | "refund_processed" | "event_reminder";
export type EmailLog = { id: number; template: EmailTemplate; status: "sent" | "failed" | "log"; error: string; created_at: Date };

const webUrl = () => (process.env.WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500) || "unknown error";

/** Kirim satu email dan catat hasilnya di email_logs. Tidak pernah melempar (kecuali DB log sendiri gagal). */
export async function sendLoggedEmail(input: {
  to: string;
  content: EmailContent;
  template: EmailTemplate;
  orderId?: number | null;
  customerId?: number | null;
  eventId?: number | null;
}): Promise<EmailLog> {
  let status: EmailLog["status"] = "sent";
  let error = "";
  if (!input.to.includes("@")) {
    status = "failed";
    error = "invalid email address";
  } else {
    try {
      const res = await mailer.send({ from: process.env.SMTP_FROM, to: input.to, subject: input.content.subject, text: input.content.text });
      if (res?.logged) status = "log";
    } catch (e) {
      status = "failed";
      error = errText(e);
    }
  }
  const [row] = await sql<EmailLog[]>`
    INSERT INTO email_logs (order_id, customer_id, event_id, to_email, template, subject, status, error)
    VALUES (${input.orderId ?? null}, ${input.customerId ?? null}, ${input.eventId ?? null}, ${input.to.slice(0, 200)},
            ${input.template}, ${input.content.subject.slice(0, 300)}, ${status}, ${error})
    RETURNING id, template, status, error, created_at
  `;
  if (status === "failed") console.error(`[email] ${input.template} ke ${input.to} gagal: ${error}`);
  return row;
}

type OrderEmailRow = OrderMessageData & {
  customer_id: number;
  event_id: number;
  email: string;
  status: string;
  notify_email_orders: boolean;
};

async function loadOrder(orderId: number): Promise<OrderEmailRow | null> {
  const [o] = await sql<OrderEmailRow[]>`
    SELECT o.id, o.customer_id, o.event_id, o.full_name, o.email, o.status, o.quantity, o.total_price::float8 AS total_price,
           o.expires_at, COALESCE(e.title, '') AS event_title, e.date AS event_date, COALESCE(e.venue, '') AS venue,
           COALESCE(tc.name, '') AS category_name, COALESCE(cu.notify_email_orders, true) AS notify_email_orders
    FROM orders o
    LEFT JOIN events e ON e.id = o.event_id
    LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
    LEFT JOIN customers cu ON cu.id = o.customer_id
    WHERE o.id = ${orderId}
  `;
  if (!o) return null;
  const holders = await sql<{ holder_name: string }[]>`
    SELECT holder_name FROM tickets WHERE order_id = ${orderId} AND holder_name <> '' ORDER BY id
  `;
  return { ...o, holders: holders.map((h) => h.holder_name) };
}

// antrean fire-and-forget; test bisa menunggu semuanya lewat flushEmail()
const inflight = new Set<Promise<unknown>>();
export const flushEmail = () => Promise.allSettled([...inflight]);
/** Titik tahan antrean untuk test (sama dengan whatsappQueue.gate). Produksi tidak pernah mengisinya. */
export const emailQueue: { gate: Promise<unknown> | null } = { gate: null };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type OrderEmail =
  | { template: "order_created" }
  | { template: "order_paid" }
  /** refund order lunas (refundId kosong) atau pembayaran yang direfund (payment_refunds.id) */
  | { template: "refund_processed"; refundId?: number };

/** Jadwalkan email pesanan (tidak ditunggu pemanggil, tidak pernah melempar). */
export function queueOrderEmail(orderId: number, mail: OrderEmail) {
  const job = (async () => {
    try {
      if (emailQueue.gate) await emailQueue.gate;
      let o: OrderEmailRow | null = null;
      // lunas / refund order: tunggu sampai transaksi pemanggil commit (status terlihat dari koneksi ini), maks ~3 detik
      const want = mail.template === "order_paid" ? "paid" : mail.template === "refund_processed" && !mail.refundId ? "refunded" : null;
      for (let i = 0; i < 30; i++) {
        await sleep(i === 0 ? 0 : 100);
        o = await loadOrder(orderId);
        if (!o) return;
        if (!want || o.status === want) break;
        o = null;
      }
      if (!o) return;
      if (!o.notify_email_orders) return; // customer mematikan email pesanan di Pengaturan
      if (mail.template === "order_created" && o.status !== "pending_payment") return;

      let content: EmailContent;
      if (mail.template === "order_created") {
        content = orderCreatedEmail(o, `${webUrl()}/orders/${o.id}${paymentMode() === "simulation" ? "/pay" : ""}`);
      } else if (mail.template === "order_paid") {
        content = orderPaidEmail(o, `${webUrl()}/orders/${o.id}`);
      } else {
        let amount = o.total_price;
        let note = "";
        if (mail.refundId) {
          const [r] = await sql<{ amount: number; customer_message: string; handled: boolean }[]>`
            SELECT amount::float8 AS amount, customer_message, handled_at IS NOT NULL AS handled
            FROM payment_refunds WHERE id = ${mail.refundId} AND order_id = ${orderId}
          `;
          if (!r || !r.handled) return;
          amount = r.amount;
          note = r.customer_message;
        }
        content = refundProcessedEmail(o, amount, note, `${webUrl()}/orders/${o.id}`);
      }
      await sendLoggedEmail({ to: o.email, content, template: mail.template, orderId: o.id, customerId: o.customer_id, eventId: o.event_id });
    } catch (e) {
      console.error(`[email] gagal memproses ${mail.template} order ${orderId}:`, errText(e));
    }
  })();
  inflight.add(job);
  void job.finally(() => inflight.delete(job));
}
