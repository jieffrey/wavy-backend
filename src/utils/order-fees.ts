// Biaya pembeli di checkout (lihat migration 013). Satu sumber untuk POST /orders, GET /payments/config,
// dan nominal Snap; klien menghitung pratinjau dengan konfigurasi yang sama dari /payments/config.
//   PLATFORM_FEE_PERCENT       persen dari harga tiket x jumlah (default 0 = tanpa biaya platform)
//   PROTECTION_FEE_PER_TICKET  harga Paket Proteksi Pasti per tiket dalam Rupiah (default 5000; 0 = semua paket proteksi mati)
// Paket proteksi (migration 018, orders.protection_package): pasti (harga di atas), aman Rp10.000, tenang Rp20.000 per tiket.

const num = (v: string | undefined, fallback: number, max: number) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 && n <= max ? n : fallback;
};

export const PROTECTION_PACKAGES = ["pasti", "aman", "tenang"] as const;
export type ProtectionPackage = (typeof PROTECTION_PACKAGES)[number];
const FIXED_PACKAGE_PRICE: Record<Exclude<ProtectionPackage, "pasti">, number> = { aman: 10_000, tenang: 20_000 };

export type FeeConfig = {
  platform_fee_percent: number;
  /** harga Paket Proteksi Pasti per tiket (klien lama: satu paket) */
  protection_fee_per_ticket: number;
  /** semua paket proteksi yang bisa dipilih; kosong = proteksi mati */
  protection_packages: { id: ProtectionPackage; price_per_ticket: number }[];
};

export const feeConfig = (): FeeConfig => {
  const pasti = Math.round(num(process.env.PROTECTION_FEE_PER_TICKET, 5000, 1_000_000));
  return {
    platform_fee_percent: num(process.env.PLATFORM_FEE_PERCENT, 0, 50),
    protection_fee_per_ticket: pasti,
    protection_packages: pasti > 0 ? [{ id: "pasti", price_per_ticket: pasti }, { id: "aman", price_per_ticket: FIXED_PACKAGE_PRICE.aman }, { id: "tenang", price_per_ticket: FIXED_PACKAGE_PRICE.tenang }] : [],
  };
};

export type OrderFees = { platform_fee: number; protection_fee: number; grand_total: number };

/** Nominal bulat Rupiah (Midtrans gross_amount wajib bilangan bulat). */
/** `protection` = paket pilihan (null = tanpa proteksi); paket yang tidak tersedia di konfigurasi = tanpa biaya. */
export function orderFees(subtotal: number, quantity: number, protection: ProtectionPackage | null, cfg: FeeConfig = feeConfig()): OrderFees {
  const platform_fee = Math.round((subtotal * cfg.platform_fee_percent) / 100);
  const price = protection ? cfg.protection_packages.find((p) => p.id === protection)?.price_per_ticket ?? 0 : 0;
  const protection_fee = price * quantity;
  return { platform_fee, protection_fee, grand_total: Math.round(subtotal) + platform_fee + protection_fee };
}

/** Yang ditagih ke customer untuk order tersimpan. */
export const amountDue = (o: { total_price: string | number; platform_fee?: string | number | null; protection_fee?: string | number | null }) =>
  Math.round(Number(o.total_price) + Number(o.platform_fee ?? 0) + Number(o.protection_fee ?? 0));
