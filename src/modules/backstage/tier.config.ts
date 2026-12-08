// Tier Event Creator (Business / Pro / Elite). Sumber tunggal target & biaya layanan; diubah di sini saja.
// Naik tier cukup dengan memenuhi SALAH SATU target pada periode berjalan (tahun kalender, WIB).
// Catatan: biaya layanan di sini adalah informasi tier; perhitungan biaya order (utils/order-fees.ts) tidak berubah.

export type TierKey = "business" | "pro" | "elite";
export type TierTargets = { gmv: number; events: number; tickets: number };
export type Tier = { key: TierKey; fee_percent: number; targets: TierTargets | null };

export const TIERS: readonly Tier[] = [
  { key: "business", fee_percent: 3.5, targets: null },
  { key: "pro", fee_percent: 2.5, targets: { gmv: 500_000_000, events: 10, tickets: 5_000 } },
  { key: "elite", fee_percent: 1.2, targets: { gmv: 5_000_000_000, events: 50, tickets: 50_000 } },
];

export type TierStats = { gmv: number; events: number; tickets: number };

const meets = (s: TierStats, t: TierTargets) => s.gmv >= t.gmv || s.events >= t.events || s.tickets >= t.tickets;

/** Tier tertinggi yang salah satu targetnya terpenuhi. */
export function tierOf(stats: TierStats): Tier {
  let current = TIERS[0];
  for (const t of TIERS) if (t.targets && meets(stats, t.targets)) current = t;
  return current;
}

/** Progres ke tier berikutnya per metrik (0..1) + keseluruhan = metrik terdekat (karena cukup salah satu). */
export function progressTo(stats: TierStats, next: Tier) {
  const t = next.targets!;
  const ratio = (v: number, target: number) => Math.min(1, target > 0 ? v / target : 1);
  const per = { gmv: ratio(stats.gmv, t.gmv), events: ratio(stats.events, t.events), tickets: ratio(stats.tickets, t.tickets) };
  return {
    per,
    overall: Math.max(per.gmv, per.events, per.tickets),
    remaining: { gmv: Math.max(0, t.gmv - stats.gmv), events: Math.max(0, t.events - stats.events), tickets: Math.max(0, t.tickets - stats.tickets) },
  };
}
