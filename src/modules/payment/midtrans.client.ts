import { createHash } from "node:crypto";

// Klien Midtrans (Snap, Core API charge + status) berbasis fetch. Objek `midtrans` sengaja bisa
// diganti di test (mock) tanpa jaringan.

export type MidtransStatus = {
  order_id: string;
  status_code: string;
  gross_amount: string;
  transaction_status: string;
  fraud_status?: string;
  payment_type?: string;
  transaction_id?: string;
  signature_key?: string;
};

export type SnapRequest = {
  orderId: string;
  grossAmount: number;
  expiryMinutes: number;
  customer: { first_name: string; email: string; phone: string };
  /** kanal Snap yang dibuka (orders.payment_channel); kosong = semua kanal aktif di akun Midtrans */
  enabledPayments?: readonly string[];
  /** halaman Wavy tujuan setelah selesai di halaman Midtrans (Snap callbacks.finish) */
  finishUrl?: string;
};

/** Kanal yang dibuat lewat Core API /v2/charge supaya QR / nomor VA / deeplink asli bisa ditampilkan di halaman Wavy. */
export const CORE_CHANNELS = ["qris", "bca_va", "gopay"] as const;
export type CoreChannel = (typeof CORE_CHANNELS)[number];
export const isCoreChannel = (c: string | null | undefined): c is CoreChannel => (CORE_CHANNELS as readonly string[]).includes(c ?? "");

export type ChargeRequest = {
  orderId: string;
  grossAmount: number;
  expiryMinutes: number;
  customer: { first_name: string; email: string; phone: string };
  channel: CoreChannel;
  /** GoPay: kembali ke halaman Wavy setelah membayar di aplikasi */
  callbackUrl?: string;
};

/**
 * Instruksi bayar dari respons charge Midtrans, hanya field yang dikirim Midtrans (tidak ada yang dikarang).
 * Tidak berisi kredensial: QR/VA/deeplink memang ditujukan untuk ditampilkan ke pembeli.
 */
export type ChargeInstructions = {
  transaction_id: string | null;
  transaction_status: string | null;
  expiry_time: string | null;
  qr_string: string | null; // QRIS: payload QR asli (dirender jadi QR di klien)
  qr_url: string | null; // action generate-qr-code (QRIS / GoPay)
  deeplink_url: string | null; // GoPay: buka aplikasi
  va_number: string | null; // BCA VA
  bank: string | null;
};

export const midtransConfig = () => {
  const serverKey = process.env.MIDTRANS_SERVER_KEY ?? "";
  const isProduction = process.env.MIDTRANS_IS_PRODUCTION === "true";
  return {
    serverKey,
    configured: serverKey.length > 0,
    snapUrl: isProduction
      ? "https://app.midtrans.com/snap/v1/transactions"
      : "https://app.sandbox.midtrans.com/snap/v1/transactions",
    apiUrl: isProduction ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com",
  };
};

const authHeader = (serverKey: string) => `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;

// sha512(order_id + status_code + gross_amount + server_key), sesuai dokumentasi Midtrans
export const midtransSignature = (orderId: string, statusCode: string, grossAmount: string, serverKey: string) =>
  createHash("sha512").update(`${orderId}${statusCode}${grossAmount}${serverKey}`).digest("hex");

// format start_time Snap dalam WIB, mis. 2026-11-20 21:30:00 +0700
const snapTime = (d: Date) => {
  const wib = new Date(d.getTime() + 7 * 60 * 60 * 1000).toISOString();
  return `${wib.slice(0, 10)} ${wib.slice(11, 19)} +0700`;
};

export class MidtransError extends Error {
  constructor(message: string, readonly httpStatus?: number) {
    super(message);
  }
}

/** Akun Midtrans tidak punya akses Core API (charge) -> pemanggil kembali ke Snap. */
export const isAccessDenied = (err: unknown) => err instanceof MidtransError && (err.httpStatus === 401 || err.httpStatus === 403);

type ChargeResponse = {
  status_code?: string;
  status_message?: string;
  transaction_id?: string;
  transaction_status?: string;
  expiry_time?: string;
  qr_string?: string;
  actions?: { name?: string; url?: string }[];
  va_numbers?: { bank?: string; va_number?: string }[];
  error?: string;
};

const chargeBody = (req: ChargeRequest) => {
  const base = {
    transaction_details: { order_id: req.orderId, gross_amount: req.grossAmount },
    customer_details: req.customer,
    custom_expiry: { expiry_duration: req.expiryMinutes, unit: "minute" },
  };
  switch (req.channel) {
    case "qris":
      return { ...base, payment_type: "qris", qris: { acquirer: "gopay" } };
    case "bca_va":
      return { ...base, payment_type: "bank_transfer", bank_transfer: { bank: "bca" } };
    case "gopay":
      return { ...base, payment_type: "gopay", gopay: req.callbackUrl ? { enable_callback: true, callback_url: req.callbackUrl } : {} };
  }
};

export const parseCharge = (json: ChargeResponse): ChargeInstructions => {
  const action = (name: string) => json.actions?.find((a) => a.name === name)?.url ?? null;
  const va = json.va_numbers?.[0];
  return {
    transaction_id: json.transaction_id ?? null,
    transaction_status: json.transaction_status ?? null,
    expiry_time: json.expiry_time ?? null,
    qr_string: json.qr_string ?? null,
    qr_url: action("generate-qr-code") ?? action("generate-qr-code-v2"),
    deeplink_url: action("deeplink-redirect"),
    va_number: va?.va_number ?? null,
    bank: va?.bank ?? null,
  };
};

export const midtrans = {
  async createSnapTransaction(req: SnapRequest): Promise<{ token: string; redirect_url: string }> {
    const cfg = midtransConfig();
    const res = await fetch(cfg.snapUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authHeader(cfg.serverKey) },
      body: JSON.stringify({
        transaction_details: { order_id: req.orderId, gross_amount: req.grossAmount },
        customer_details: req.customer,
        expiry: { start_time: snapTime(new Date()), unit: "minute", duration: req.expiryMinutes },
        ...(req.enabledPayments?.length ? { enabled_payments: req.enabledPayments } : {}),
        ...(req.finishUrl ? { callbacks: { finish: req.finishUrl } } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { token?: string; redirect_url?: string; error_messages?: string[] };
    if (!res.ok || !json.token || !json.redirect_url) {
      throw new MidtransError(`snap ${res.status}: ${(json.error_messages ?? []).join("; ") || "no token"}`, res.status);
    }
    return { token: json.token, redirect_url: json.redirect_url };
  },

  // Core API: transaksi langsung untuk satu kanal; status_code 201 = pending (menunggu pembayaran)
  async charge(req: ChargeRequest): Promise<ChargeInstructions> {
    const cfg = midtransConfig();
    const res = await fetch(`${cfg.apiUrl}/v2/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authHeader(cfg.serverKey) },
      body: JSON.stringify(chargeBody(req)),
    });
    const json = (await res.json().catch(() => ({}))) as ChargeResponse;
    const http = res.ok ? Number(json.status_code) || res.status : res.status;
    if (!res.ok || json.status_code !== "201") {
      throw new MidtransError(`charge ${res.status} ${json.status_code ?? ""} ${json.status_message ?? json.error ?? ""}`.trim(), http);
    }
    return parseCharge(json);
  },

  // null = transaksi belum ada di Midtrans (customer belum memilih metode bayar)
  async getStatus(orderId: string): Promise<MidtransStatus | null> {
    const cfg = midtransConfig();
    const res = await fetch(`${cfg.apiUrl}/v2/${encodeURIComponent(orderId)}/status`, {
      headers: { Accept: "application/json", Authorization: authHeader(cfg.serverKey) },
    });
    const json = (await res.json().catch(() => ({}))) as MidtransStatus;
    if (json.status_code === "404") return null;
    if (!res.ok || !json.transaction_status) throw new MidtransError(`status ${res.status} ${json.status_code ?? ""}`);
    return json;
  },

  // Tutup transaksi yang masih pending supaya tidak bisa dibayar lagi (Core API "expire", juga untuk Snap).
  // Sukses = status_code "407" (transaction_status "expire"); selain itu dilempar sebagai MidtransError.
  async expireTransaction(orderId: string): Promise<void> {
    const cfg = midtransConfig();
    const res = await fetch(`${cfg.apiUrl}/v2/${encodeURIComponent(orderId)}/expire`, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: authHeader(cfg.serverKey) },
    });
    const json = (await res.json().catch(() => ({}))) as { status_code?: string; status_message?: string };
    if (json.status_code !== "407") throw new MidtransError(`expire ${res.status} ${json.status_code ?? ""} ${json.status_message ?? ""}`.trim());
  },
};
