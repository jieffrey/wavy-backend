import { sql } from "../../db/client";
import { fail, ok, type Result } from "../../types/result";
import { WA_NUMBER } from "../../utils/buyer-data";
import { effectiveWaOrders } from "../../utils/notify-prefs";
import { paymentMode } from "../../utils/payment-mode";
import { rateLimit } from "../../utils/rate-limit";
import { whatsapp } from "./whatsapp.provider";
import { orderCreatedMessage, orderPaidMessage, type OrderMessageData } from "./whatsapp.templates";

// Notifikasi WhatsApp order. Aturan:
//   - otomatis (order dibuat, lunas) hanya bila customer memilih "Ya" di checkout (orders.wa_consent)
//     dan WA pesanan di Pengaturan menyala (customers.notify_wa_orders, nilai efektif utils/notify-prefs.ts); kirim ulang manual tidak terpengaruh
//   - tidak pernah melempar ke alur utama: hasil (sent/failed + error) dicatat di whatsapp_logs
//   - pesan "lunas" dijadwalkan oleh markOrderPaid di dalam transaksi, tapi baru dikirim setelah order
//     terlihat paid dari koneksi lain (= transaksi sudah commit); rollback -> tidak ada pesan

export type WaTemplate = "order_created" | "order_paid" | "ticket_resend" | "event_reminder";
export type WaLog = { id: number; template: WaTemplate; status: "sent" | "failed"; error: string; created_at: Date };

type OrderMsgRow = OrderMessageData & {
  customer_id: number;
  phone: string;
  status: string;
  wa_consent: string;
  total_price: number;
  /** Pengaturan > Notifikasi > WhatsApp pesanan (migration 014) */
  notify_wa_orders: boolean;
};

const webUrl = () => (process.env.WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");

async function loadOrder(orderId: number): Promise<OrderMsgRow | null> {
  const [o] = await sql<OrderMsgRow[]>`
    SELECT o.id, o.customer_id, o.full_name, o.phone, o.status, o.wa_consent, o.quantity,
           (o.total_price + o.platform_fee + o.protection_fee)::float8 AS total_price, -- yang dibayar customer (migration 013)
           o.expires_at, COALESCE(e.title, '') AS event_title, e.date AS event_date, COALESCE(e.venue, '') AS venue,
           COALESCE(tc.name, '') AS category_name, ${effectiveWaOrders("cu")} AS notify_wa_orders
    FROM orders o
    LEFT JOIN customers cu ON cu.id = o.customer_id
    LEFT JOIN events e ON e.id = o.event_id
    LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
    WHERE o.id = ${orderId}
  `;
  if (!o) return null;
  const holders = await sql<{ holder_name: string }[]>`
    SELECT holder_name FROM tickets WHERE order_id = ${orderId} AND holder_name <> '' ORDER BY id
  `;
  return { ...o, holders: holders.map((h) => h.holder_name) };
}

async function record(o: OrderMsgRow, template: WaTemplate, message: string, provider: "fonnte" | "log", status: "sent" | "failed", error = "", ref: string | null = null) {
  const [row] = await sql<WaLog[]>`
    INSERT INTO whatsapp_logs (order_id, customer_id, to_number, template, message, provider, status, error, provider_ref)
    VALUES (${o.id}, ${o.customer_id}, ${o.phone.slice(0, 30)}, ${template}, ${message}, ${provider}, ${status},
            ${error.slice(0, 500)}, ${ref})
    RETURNING id, template, status, error, created_at
  `;
  return row;
}

/** Kirim satu pesan untuk order dan catat hasilnya. Tidak pernah melempar (kecuali DB log sendiri gagal). */
async function send(o: OrderMsgRow, template: WaTemplate): Promise<WaLog> {
  const message =
    template === "order_created"
      ? orderCreatedMessage(o, `${webUrl()}/orders/${o.id}${paymentMode() === "simulation" ? "/pay" : ""}`)
      : orderPaidMessage(o, `${webUrl()}/orders/${o.id}`, template === "ticket_resend");
  const provider = whatsapp.provider();
  if (!WA_NUMBER.test(o.phone)) return record(o, template, message, provider.name, "failed", "invalid WhatsApp number");
  const res = await provider.sendWhatsApp(o.phone, message).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
  return res.ok
    ? record(o, template, message, provider.name, "sent", "", res.ref ?? null)
    : record(o, template, message, provider.name, "failed", res.error || "unknown error");
}

// antrean fire-and-forget; test bisa menunggu semuanya lewat flushWhatsApp()
const inflight = new Set<Promise<unknown>>();
export const flushWhatsApp = () => Promise.allSettled([...inflight]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Titik tahan antrean untuk test (seperti whatsapp.provider): bila `gate` diisi, job menunggu promise itu sebelum
 * membaca order. Produksi tidak pernah mengisinya, jadi perilaku tidak berubah.
 */
export const whatsappQueue: { gate: Promise<unknown> | null } = { gate: null };

/**
 * Jadwalkan WA otomatis untuk order (tidak ditunggu pemanggil, tidak pernah melempar).
 * order_paid menunggu sampai status paid terlihat (transaksi markOrderPaid sudah commit), maks ~3 detik.
 */
export function queueOrderWhatsApp(orderId: number, template: "order_created" | "order_paid") {
  const job = (async () => {
    try {
      if (whatsappQueue.gate) await whatsappQueue.gate;
      let o: OrderMsgRow | null = null;
      for (let i = 0; i < 30; i++) {
        await sleep(i === 0 ? 0 : 100);
        o = await loadOrder(orderId);
        if (!o) return;
        if (template === "order_created" || o.status === "paid") break;
        o = null;
      }
      if (!o) return; // transaksi pelunasan batal / belum commit
      if (o.wa_consent !== "Ya") return; // customer memilih tidak menerima WA di checkout
      if (!o.notify_wa_orders) return; // atau mematikan WA pesanan di Pengaturan
      if (template === "order_created" && o.status !== "pending_payment") return;
      await send(o, template);
    } catch (e) {
      console.error(`[whatsapp] gagal memproses ${template} order ${orderId}:`, e instanceof Error ? e.message : e);
    }
  })();
  inflight.add(job);
  void job.finally(() => inflight.delete(job));
}

export const whatsappService = {
  // tombol "Kirim ulang ke WhatsApp" (permintaan eksplisit customer): hanya order lunas, maks 3x / 10 menit per order
  async resend(customerId: number, orderId: number): Promise<Result<WaLog>> {
    if (!Number.isSafeInteger(orderId)) return fail(404, "order not found");
    const o = await loadOrder(orderId);
    if (!o || o.customer_id !== customerId) return fail(404, "order not found");
    if (o.status !== "paid") return fail(409, "order is not paid yet", "ORDER_NOT_PAID");
    if (!rateLimit(`wa-resend:${orderId}`, 3, 10 * 60 * 1000))
      return fail(429, "too many resend requests, try again later", "RATE_LIMITED");
    return ok(await send(o, "ticket_resend"));
  },

  async lastForOrder(orderId: number): Promise<WaLog | null> {
    const [row] = await sql<WaLog[]>`
      SELECT id, template, status, error, created_at FROM whatsapp_logs WHERE order_id = ${orderId}
      ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    return row ?? null;
  },
};
