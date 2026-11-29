import type { ErrorCode } from "../types/result";

// PRD §4.1 — satu-satunya sumber status penjualan. Dipakai GET /concerts,
// GET /concerts/:id, dan POST /orders. Jangan hitung ulang di tempat lain.
export type SalesStatus = "upcoming" | "open" | "closed" | "sold_out";

export type SalesWindow = {
  status: string; // events.status: draft | published | closed
  sales_start_at: Date | null; // null = tidak ada batas awal
  sales_end_at: Date | null; // null = tidak ada batas akhir
};

// Urutan prioritas bila beberapa kondisi berlaku sekaligus: closed > upcoming > sold_out > open.
//   closed   : bukan `published` (close manual / draft) atau now >= sales_end_at
//   upcoming : now < sales_start_at
//   sold_out : total sisa kuota semua kategori = 0 (rumus di utils/quota.ts)
// `now` sebaiknya now() dari DB supaya satu jam dengan hitungan kuota & expiry.
export function salesStatus(event: SalesWindow, totalRemaining: number, now: Date): SalesStatus {
  if (event.status !== "published") return "closed";
  if (event.sales_end_at && now >= event.sales_end_at) return "closed";
  if (event.sales_start_at && now < event.sales_start_at) return "upcoming";
  if (totalRemaining <= 0) return "sold_out";
  return "open";
}

// Per kategori: sold_out kalau sisa kategori 0, selain itu ikut status event.
export const categorySalesStatus = (eventStatus: SalesStatus, remaining: number): SalesStatus =>
  remaining <= 0 ? "sold_out" : eventStatus;

// Error POST /orders untuk status selain open.
export function salesError(
  event: SalesWindow,
  status: Exclude<SalesStatus, "open">,
): { message: string; code: ErrorCode } {
  switch (status) {
    case "upcoming":
      return { message: "ticket sales have not started yet", code: "SALES_NOT_STARTED" };
    case "sold_out":
      return { message: "tickets are sold out", code: "QUOTA_EXCEEDED" };
    case "closed":
      return event.status === "published"
        ? { message: "ticket sales have ended", code: "SALES_ENDED" }
        : { message: "ticket sales are closed for this event", code: "SALES_CLOSED" };
  }
}

// ---------------------------------------------------------------------------
// v3: periode & aktif per kategori (PLAN-v3 §1.3). Jendela efektif kategori =
// [GREATEST(event.sales_start_at, cat.sales_start_at), LEAST(event.sales_end_at, cat.sales_end_at)]
// (NULL = tanpa batas), jadi kategori tidak pernah dijual di luar tenggat event.
// ---------------------------------------------------------------------------
export type CategorySalesStatus = SalesStatus | "inactive";

export type CategoryWindow = {
  is_active: boolean;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
};

const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);
const earlier = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a < b ? a : b);

export const effectiveWindow = (event: SalesWindow, cat: CategoryWindow) => ({
  start: later(event.sales_start_at, cat.sales_start_at),
  end: earlier(event.sales_end_at, cat.sales_end_at),
});

// Urutan: inactive > closed > upcoming > sold_out > open
export function categoryStatus(event: SalesWindow, cat: CategoryWindow, remaining: number, now: Date): CategorySalesStatus {
  if (!cat.is_active) return "inactive";
  const { start, end } = effectiveWindow(event, cat);
  return salesStatus({ status: event.status, sales_start_at: start, sales_end_at: end }, remaining, now);
}

// Status event = agregat kategori aktif: ada yang open -> open; ada yang upcoming -> upcoming;
// ada yang sold_out -> sold_out; selain itu closed. Tanpa kategori aktif -> rumus lama dengan sisa 0.
export function eventStatusFromCategories(event: SalesWindow, statuses: CategorySalesStatus[], now: Date): SalesStatus {
  const base = salesStatus(event, 1, now);
  if (base === "closed") return "closed";
  const active = statuses.filter((s): s is SalesStatus => s !== "inactive");
  if (!active.length) return salesStatus(event, 0, now);
  if (active.includes("open")) return "open";
  if (active.includes("upcoming")) return "upcoming";
  if (active.includes("sold_out")) return "sold_out";
  return "closed";
}

export type CategoryState = CategoryWindow & { remaining: number };

// Bentuk JSON kategori per event untuk query daftar (lihat categoryStatesSql).
export function eventStatusOf(event: SalesWindow, cats: CategoryState[] | null, now: Date) {
  const list = (cats ?? []).map((c) => ({
    ...c,
    sales_start_at: c.sales_start_at ? new Date(c.sales_start_at) : null,
    sales_end_at: c.sales_end_at ? new Date(c.sales_end_at) : null,
  }));
  const statuses = list.map((c) => categoryStatus(event, c, c.remaining, now));
  const remaining = list.reduce((n, c, i) => n + (statuses[i] === "inactive" ? 0 : c.remaining), 0);
  return { sales_status: eventStatusFromCategories(event, statuses, now), remaining };
}
