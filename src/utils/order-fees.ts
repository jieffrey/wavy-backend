// Biaya pembeli di checkout (lihat migration 013). Satu sumber untuk POST /orders, GET /payments/config,
// dan nominal Snap; klien menghitung pratinjau dengan konfigurasi yang sama dari /payments/config.
//   PLATFORM_FEE_PERCENT       persen dari harga tiket x jumlah (default 0 = tanpa biaya platform)
//   PROTECTION_FEE_PER_TICKET  harga Paket Proteksi per tiket dalam Rupiah (default 5000; 0 = fitur mati)

const num = (v: string | undefined, fallback: number, max: number) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 && n <= max ? n : fallback;
};

export type FeeConfig = { platform_fee_percent: number; protection_fee_per_ticket: number };

export const feeConfig = (): FeeConfig => ({
  platform_fee_percent: num(process.env.PLATFORM_FEE_PERCENT, 0, 50),
  protection_fee_per_ticket: Math.round(num(process.env.PROTECTION_FEE_PER_TICKET, 5000, 1_000_000)),
});

export type OrderFees = { platform_fee: number; protection_fee: number; grand_total: number };

/** Nominal bulat Rupiah (Midtrans gross_amount wajib bilangan bulat). */
export function orderFees(subtotal: number, quantity: number, protection: boolean, cfg: FeeConfig = feeConfig()): OrderFees {
  const platform_fee = Math.round((subtotal * cfg.platform_fee_percent) / 100);
  const protection_fee = protection ? cfg.protection_fee_per_ticket * quantity : 0;
  return { platform_fee, protection_fee, grand_total: Math.round(subtotal) + platform_fee + protection_fee };
}

/** Yang ditagih ke customer untuk order tersimpan. */
export const amountDue = (o: { total_price: string | number; platform_fee?: string | number | null; protection_fee?: string | number | null }) =>
  Math.round(Number(o.total_price) + Number(o.platform_fee ?? 0) + Number(o.protection_fee ?? 0));
