// Template pesan WhatsApp (bahasa Indonesia, format teks WA: *tebal*). Tanpa NIK sama sekali.

export type OrderMessageData = {
  id: number;
  full_name: string;
  event_title: string;
  event_date: Date | null;
  venue: string;
  category_name: string;
  quantity: number;
  total_price: number;
  expires_at: Date | null;
  holders: string[];
};

export const rupiah = (n: number) => `Rp${new Intl.NumberFormat("id-ID").format(Math.round(n))}`;
export const wib = (d: Date) =>
  `${new Intl.DateTimeFormat("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Jakarta",
  }).format(d)} WIB`;
export const jam = (d: Date) =>
  `${new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Jakarta" }).format(d)} WIB`;

const greeting = (name: string) => `Halo ${name.trim() || "Kak"},`;

const orderLines = (o: OrderMessageData) =>
  [
    `🎫 *${o.event_title}*`,
    o.event_date ? `📅 ${wib(o.event_date)}` : null,
    o.venue ? `📍 ${o.venue}` : null,
    `Kategori: ${o.category_name} · ${o.quantity} tiket`,
    `Total: *${rupiah(o.total_price)}*`,
  ].filter(Boolean) as string[];

export function orderCreatedMessage(o: OrderMessageData, payUrl: string): string {
  return [
    greeting(o.full_name),
    "",
    `Pesanan *#${o.id}* di Wavy sudah dibuat dan menunggu pembayaran.`,
    "",
    ...orderLines(o),
    "",
    o.expires_at ? `⏰ Bayar sebelum *${jam(o.expires_at)}* (15 menit sejak pesanan dibuat).` : null,
    "Lewat batas waktu, pesanan otomatis kedaluwarsa dan tiket dilepas kembali.",
    "",
    `Bayar sekarang: ${payUrl}`,
    "",
    "— Wavy",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

export function orderPaidMessage(o: OrderMessageData, ticketUrl: string, resend = false): string {
  return [
    greeting(o.full_name),
    "",
    resend
      ? `Berikut e-ticket untuk pesanan *#${o.id}* kamu.`
      : `Pembayaran pesanan *#${o.id}* sudah kami terima. Terima kasih! 🎉`,
    "",
    ...orderLines(o),
    ...(o.holders.length ? ["", "Pemegang tiket:", ...o.holders.map((h, i) => `${i + 1}. ${h}`)] : []),
    "",
    `Lihat e-ticket & QR: ${ticketUrl}`,
    "",
    "Tunjukkan QR di gate saat check-in. Satu QR hanya bisa dipindai sekali, jangan bagikan ke orang lain.",
    "",
    "— Wavy",
  ].join("\n");
}
