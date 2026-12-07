// PAYMENT_MODE menentukan cara customer membayar:
//   simulation (default) — halaman bayar buatan Wavy + POST /payments/:orderId/simulate, tanpa simulator Midtrans
//   midtrans             — Midtrans Snap (sandbox/production, lihat wavy-next/docs/MIDTRANS.md)
// Verifikasi manual EO/admin tetap tersedia di kedua mode.
export type PaymentMode = "midtrans" | "simulation";

export const paymentMode = (): PaymentMode => (process.env.PAYMENT_MODE === "midtrans" ? "midtrans" : "simulation");

// metode yang bisa dipilih di halaman bayar simulasi (tampilan saja; disimpan di orders.payment_type)
export const SIMULATED_METHODS = [
  "va_bca",
  "va_bni",
  "va_bri",
  "va_mandiri",
  "qris",
  "gopay",
  "ovo",
  "dana",
  "shopeepay",
] as const;
export type SimulatedMethod = (typeof SIMULATED_METHODS)[number];

// Kanal Midtrans Snap yang bisa dipilih di checkout (aktif di akun sandbox Wavy, dicek 2026-12-07).
// Disimpan di orders.payment_channel lalu dikirim sebagai enabled_payments, sehingga Snap langsung membuka kanal itu.
export const PAYMENT_CHANNELS = {
  credit_card: ["credit_card"],
  bca_va: ["bca_va"],
  echannel: ["echannel"], // Mandiri Bill Payment
  bni_va: ["bni_va"],
  bri_va: ["bri_va"],
  permata_va: ["permata_va"],
  cimb_va: ["cimb_va"],
  bsi_va: ["bsi_va"],
  gopay: ["gopay"],
  shopeepay: ["shopeepay"],
  ovo: ["ovo"],
  dana: ["dana"],
  akulaku: ["akulaku"],
  kredivo: ["kredivo"],
  qris: ["other_qris", "qris"],
} as const satisfies Record<string, readonly string[]>;
export type PaymentChannel = keyof typeof PAYMENT_CHANNELS;
export const PAYMENT_CHANNEL_IDS = Object.keys(PAYMENT_CHANNELS) as [PaymentChannel, ...PaymentChannel[]];
