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
