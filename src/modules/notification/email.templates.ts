// Template email otomatis (teks biasa, bahasa Indonesia). Tanpa NIK sama sekali.
import { jam, rupiah, wib, type OrderMessageData } from "./whatsapp.templates";

export type EmailContent = { subject: string; text: string };

const hello = (name: string) => `Halo ${name.trim() || "Kak"},`;
const footer = ["", "Salam,", "Tim Wavy", "", "Email ini dikirim otomatis. Atur notifikasi email di Pengaturan akun Wavy."];

const orderLines = (o: OrderMessageData) =>
  [
    `Event    : ${o.event_title}`,
    o.event_date ? `Waktu    : ${wib(o.event_date)}` : null,
    o.venue ? `Lokasi   : ${o.venue}` : null,
    `Kategori : ${o.category_name} · ${o.quantity} tiket`,
    `Total    : ${rupiah(o.total_price)}`,
  ].filter((l): l is string => l !== null);

export function orderCreatedEmail(o: OrderMessageData, payUrl: string): EmailContent {
  return {
    subject: `Pesanan #${o.id} menunggu pembayaran — ${o.event_title}`,
    text: [
      hello(o.full_name),
      "",
      `Pesanan #${o.id} di Wavy sudah dibuat dan menunggu pembayaran.`,
      "",
      ...orderLines(o),
      "",
      o.expires_at ? `Bayar sebelum ${jam(o.expires_at)} (15 menit sejak pesanan dibuat).` : null,
      "Lewat batas waktu, pesanan otomatis kedaluwarsa dan tiket dilepas kembali.",
      "",
      `Bayar sekarang: ${payUrl}`,
      ...footer,
    ]
      .filter((l) => l !== null)
      .join("\n"),
  };
}

export function orderPaidEmail(o: OrderMessageData, ticketUrl: string): EmailContent {
  return {
    subject: `Pembayaran diterima — e-ticket pesanan #${o.id}`,
    text: [
      hello(o.full_name),
      "",
      `Pembayaran pesanan #${o.id} sudah kami terima. Terima kasih!`,
      "",
      ...orderLines(o),
      ...(o.holders.length ? ["", "Pemegang tiket:", ...o.holders.map((h, i) => `${i + 1}. ${h}`)] : []),
      "",
      `Lihat e-ticket & QR: ${ticketUrl}`,
      "",
      "Tunjukkan QR di gate saat check-in. Satu QR hanya bisa dipindai sekali, jangan bagikan ke orang lain.",
      ...footer,
    ].join("\n"),
  };
}

export function refundProcessedEmail(o: OrderMessageData, amount: number, note: string, orderUrl: string): EmailContent {
  return {
    subject: `Refund pesanan #${o.id} sudah diproses`,
    text: [
      hello(o.full_name),
      "",
      `Refund untuk pesanan #${o.id} sudah diproses sebesar ${rupiah(amount)}.`,
      "",
      ...orderLines(o),
      ...(note.trim() ? ["", `Catatan dari penyelenggara: ${note.trim()}`] : []),
      "",
      "Dana dikembalikan ke metode pembayaran yang kamu pakai; waktu masuknya mengikuti bank / penyedia pembayaran.",
      `Detail pesanan: ${orderUrl}`,
      ...footer,
    ].join("\n"),
  };
}

export type ReminderData = { name: string; event_title: string; event_date: Date; venue: string; tickets: number };

export function eventReminderEmail(r: ReminderData, ticketsUrl: string): EmailContent {
  return {
    subject: `Besok: ${r.event_title}`,
    text: [
      hello(r.name),
      "",
      `Pengingat: ${r.event_title} berlangsung besok.`,
      "",
      `Waktu  : ${wib(r.event_date)}`,
      r.venue ? `Lokasi : ${r.venue}` : null,
      `Tiket  : ${r.tickets} tiket atas nama kamu`,
      "",
      `Siapkan QR e-ticket: ${ticketsUrl}`,
      "Datang lebih awal untuk antre check-in. Satu QR hanya bisa dipindai sekali.",
      ...footer,
    ]
      .filter((l) => l !== null)
      .join("\n"),
  };
}

export function eventReminderWhatsApp(r: ReminderData, ticketsUrl: string): string {
  return [
    `Halo ${r.name.trim() || "Kak"},`,
    "",
    `Pengingat: *${r.event_title}* berlangsung besok.`,
    "",
    `📅 ${wib(r.event_date)}`,
    r.venue ? `📍 ${r.venue}` : null,
    `🎫 ${r.tickets} tiket atas nama kamu`,
    "",
    `Siapkan QR e-ticket: ${ticketsUrl}`,
    "",
    "— Wavy",
  ]
    .filter((l) => l !== null)
    .join("\n");
}
