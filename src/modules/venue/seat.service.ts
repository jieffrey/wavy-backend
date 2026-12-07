import type { Sql, TransactionSql } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { MAX_TICKETS_PER_ORDER } from "../customer/customer.schema";
import { venueLayoutSchema, type VenueLayout } from "./venue.layout";
import { sectionSeats, type SeatRef } from "./venue.seats";
import { categoryStatus, salesError, salesStatus, type CategoryWindow, type SalesWindow } from "../../utils/sales-status";

// Kursi bernomor (migration 009). Aturan:
//   - kursi dibuat dari layout template untuk section yang dipetakan ke kategori selection_mode = 'seat';
//     kuota kategori seat = jumlah kursinya (disetel ulang setiap mapping/mode berubah)
//   - perubahan mapping/mode yang menghapus atau memindahkan kursi terjual atau sedang ditahan ditolak (SEATS_SOLD)
//   - hold 10 menit, satu kursi satu hold (PK seat_holds.seat_id); hold yang sudah jadi order ikut masa berlaku order
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = Sql<any> | TransactionSql<any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = TransactionSql<any>;

export const HOLD_MINUTES = 10;
const posKey = (section: string, row: number, seat: number) => `${section}|${row}|${seat}`;

/** Batal transaksi dengan hasil error (sql.begin hanya rollback bila callback melempar). */
export class SeatRollback extends Error {
  constructor(public result: Result<never>) {
    super(result.ok ? "" : result.error);
  }
}
export async function rollbackOnFail<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SeatRollback) return err.result;
    throw err;
  }
}

async function eventLayout(db: Db, eventId: number): Promise<VenueLayout | null> {
  const [row] = await db<{ layout: unknown }[]>`
    SELECT t.layout FROM events e JOIN venue_templates t ON t.key = e.venue_template WHERE e.id = ${eventId}
  `;
  if (!row) return null;
  const parsed = venueLayoutSchema.safeParse(row.layout);
  return parsed.success ? parsed.data : null;
}

/**
 * Samakan event_seats dengan mapping yang DIINGINKAN (dipanggil sebelum/ sesudah tabel mapping ditulis, lihat
 * venue.service.setMapping). Langkah `phase`:
 *   "check+prune": tolak bila kursi terjual/ditahan tersentuh, lalu hapus kursi yang tidak diinginkan lagi
 *   "fill":        sisipkan kursi baru, pindahkan kategori, setel kuota kategori seat
 */
export async function syncSeats(
  tx: Tx,
  eventId: number,
  mapping: { key: string; category_id: number }[],
  layout: VenueLayout | null,
  phase: "check+prune" | "fill"
): Promise<Result<null>> {
  const seatCats = new Set(
    (
      await tx<{ id: number }[]>`
        SELECT id::int FROM ticket_categories WHERE event_id = ${eventId} AND selection_mode = 'seat'
      `
    ).map((c) => c.id)
  );
  const desired = new Map<string, { section: string; row: number; seat: number; category: number }>();
  if (layout) {
    for (const m of mapping) {
      if (!seatCats.has(m.category_id)) continue;
      for (const s of sectionSeats(layout, m.key))
        desired.set(posKey(m.key, s.row, s.seat), { section: m.key, row: s.row, seat: s.seat, category: m.category_id });
    }
  }
  const existing = await tx<
    { id: number; section_key: string; row_no: number; seat_no: number; ticket_category_id: number; taken: boolean }[]
  >`
    SELECT s.id::int, s.section_key, s.row_no, s.seat_no, s.ticket_category_id::int,
           (s.status = 'sold' OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now())) AS taken
    FROM event_seats s WHERE s.event_id = ${eventId}
    FOR UPDATE OF s
  `;

  if (phase === "check+prune") {
    const touched = new Set<string>();
    const remove: number[] = [];
    for (const s of existing) {
      const want = desired.get(posKey(s.section_key, s.row_no, s.seat_no));
      const changes = !want || want.category !== s.ticket_category_id;
      if (changes && s.taken) touched.add(s.section_key);
      if (!want) remove.push(s.id);
    }
    if (touched.size)
      return fail(409, `seats already sold or held in section ${[...touched].sort().join(", ")}`, "SEATS_SOLD", {
        sections: [...touched].sort(),
      });
    if (remove.length) await tx`DELETE FROM event_seats WHERE id IN ${tx(remove)}`;
    return ok(null);
  }

  const have = new Map(existing.map((s) => [posKey(s.section_key, s.row_no, s.seat_no), s]));
  const insert = { e: [] as number[], k: [] as string[], r: [] as number[], n: [] as number[], c: [] as number[] };
  const moves = new Map<number, number[]>();
  for (const [k, d] of desired) {
    const cur = have.get(k);
    if (!cur) {
      insert.e.push(eventId);
      insert.k.push(d.section);
      insert.r.push(d.row);
      insert.n.push(d.seat);
      insert.c.push(d.category);
    } else if (cur.ticket_category_id !== d.category) {
      moves.set(d.category, [...(moves.get(d.category) ?? []), cur.id]);
    }
  }
  if (insert.k.length)
    await tx`
      INSERT INTO event_seats (event_id, section_key, row_no, seat_no, ticket_category_id)
      SELECT * FROM unnest(${insert.e}::bigint[], ${insert.k}::text[], ${insert.r}::int[], ${insert.n}::int[], ${insert.c}::bigint[])
    `;
  for (const [cat, ids] of moves) await tx`UPDATE event_seats SET ticket_category_id = ${cat} WHERE id IN ${tx(ids)}`;
  // kuota kategori seat = jumlah kursinya (kategori seat tanpa section dipetakan: kuota tidak diubah, tidak bisa dibeli)
  await tx`
    UPDATE ticket_categories tc SET quota = x.n
    FROM (SELECT ticket_category_id, COUNT(*)::int AS n FROM event_seats WHERE event_id = ${eventId} GROUP BY 1) x
    WHERE tc.id = x.ticket_category_id AND tc.selection_mode = 'seat'
  `;
  return ok(null);
}

/** Mapping & layout saat ini (untuk sync setelah mode kategori berubah). */
export async function resyncEventSeats(tx: Tx, eventId: number): Promise<Result<null>> {
  const layout = await eventLayout(tx, eventId);
  const mapping = await tx<{ key: string; category_id: number }[]>`
    SELECT section_key AS key, ticket_category_id::int AS category_id FROM event_venue_sections WHERE event_id = ${eventId}
  `;
  const pruned = await syncSeats(tx, eventId, mapping, layout, "check+prune");
  if (!pruned.ok) return pruned;
  return syncSeats(tx, eventId, mapping, layout, "fill");
}

type SeatRow = { id: number; section_key: string; row_no: number; seat_no: number; ticket_category_id: number; status: string };
const refOf = (s: SeatRow): SeatRef => ({ section: s.section_key, row: s.row_no, seat: s.seat_no });

/** Ambil kursi event berdasarkan (section, baris, nomor); urutan hasil = urutan refs. null = ada yang tidak ada. */
async function seatsByRef(db: Db, eventId: number, refs: SeatRef[]): Promise<SeatRow[] | null> {
  if (!refs.length) return [];
  const rows = await db<SeatRow[]>`
    SELECT s.id::int, s.section_key, s.row_no, s.seat_no, s.ticket_category_id::int, s.status
    FROM event_seats s
    JOIN unnest(${refs.map((r) => r.section)}::text[], ${refs.map((r) => r.row)}::int[], ${refs.map((r) => r.seat)}::int[])
      AS q(section_key, row_no, seat_no)
      ON s.section_key = q.section_key AND s.row_no = q.row_no AND s.seat_no = q.seat_no
    WHERE s.event_id = ${eventId}
  `;
  const byPos = new Map(rows.map((r) => [posKey(r.section_key, r.row_no, r.seat_no), r]));
  const out = refs.map((r) => byPos.get(posKey(r.section, r.row, r.seat)));
  return out.every(Boolean) ? (out as SeatRow[]) : null;
}

type HoldView = { category_id: number | null; expires_at: Date | null; seats: SeatRef[] };

async function holdView(db: Db, eventId: number, customerId: number): Promise<HoldView> {
  const rows = await db<(SeatRow & { expires_at: Date })[]>`
    SELECT s.id::int, s.section_key, s.row_no, s.seat_no, s.ticket_category_id::int, s.status, h.expires_at
    FROM seat_holds h JOIN event_seats s ON s.id = h.seat_id
    WHERE h.event_id = ${eventId} AND h.customer_id = ${customerId} AND h.order_id IS NULL AND h.expires_at > now()
    ORDER BY s.section_key, s.row_no, s.seat_no
  `;
  return {
    category_id: rows[0]?.ticket_category_id ?? null,
    expires_at: rows.length ? rows.reduce((m, r) => (r.expires_at < m ? r.expires_at : m), rows[0].expires_at) : null,
    seats: rows.map(refOf),
  };
}

/**
 * Hold kursi mengikuti aturan yang sama dengan POST /orders (customer.service.reserveOrder): EO aktif, event
 * published & dalam tenggat jual, kategori aktif & dalam periode jualnya. Kuota tidak dicek di sini: kategori seat
 * kuotanya = jumlah kursi, ketersediaan dicek per kursi (sold / hold).
 */
async function saleOpen(tx: Tx, eventId: number, categoryId: number): Promise<Result<null>> {
  const [ev] = await tx<(SalesWindow & { organizer_status: string; now: Date })[]>`
    SELECT e.status, e.sales_start_at, e.sales_end_at, now() AS now, o.status AS organizer_status
    FROM events e JOIN organizers o ON o.id = e.organizer_id WHERE e.id = ${eventId}
  `;
  if (!ev) return fail(404, "event not found");
  if (ev.organizer_status !== "active") return fail(409, "ticket sales for this event are suspended", "ORGANIZER_SUSPENDED");
  const status = salesStatus(ev, 1, ev.now);
  if (status !== "open") {
    const { message, code } = salesError(ev, status);
    return fail(409, message, code);
  }
  const [cat] = await tx<(CategoryWindow & { selection_mode: string })[]>`
    SELECT is_active, sales_start_at, sales_end_at, selection_mode FROM ticket_categories WHERE id = ${categoryId}
  `;
  if (!cat?.is_active) return fail(409, "this ticket category is not available", "CATEGORY_INACTIVE");
  const catStatus = categoryStatus(ev, cat, 1, ev.now);
  if (catStatus !== "open")
    return fail(409, "this ticket category is not on sale right now", "CATEGORY_NOT_ON_SALE", {
      sales_status: catStatus,
      sales_start_at: cat.sales_start_at,
      sales_end_at: cat.sales_end_at,
    });
  if (cat.selection_mode !== "seat") return fail(400, "this ticket category is not sold per seat", "NOT_SEAT_CATEGORY");
  return ok(null);
}

export const seatService = {
  /** GET /concerts/:id/seats?section=A1 — ringan: hanya kursi yang tidak tersedia. */
  async status(eventId: number, section: string) {
    const rows = await sql<{ row_no: number; seat_no: number; sold: boolean }[]>`
      SELECT s.row_no, s.seat_no, (s.status = 'sold') AS sold
      FROM event_seats s
      WHERE s.event_id = ${eventId} AND s.section_key = ${section}
        AND (s.status = 'sold' OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()))
      ORDER BY s.row_no, s.seat_no
    `;
    return ok({
      section,
      sold: rows.filter((r) => r.sold).map((r) => [r.row_no, r.seat_no]),
      held: rows.filter((r) => !r.sold).map((r) => [r.row_no, r.seat_no]),
    });
  },

  /**
   * GET /concerts/:id/seats/status — kursi tidak tersedia di SEMUA section kursi bernomor sekaligus
   * ([section, baris, kursi]); dipakai tampilan stadion supaya kursi tiap section terlihat tanpa satu request per section.
   */
  async statusAll(eventId: number) {
    const rows = await sql<{ section_key: string; row_no: number; seat_no: number; sold: boolean }[]>`
      SELECT s.section_key, s.row_no, s.seat_no, (s.status = 'sold') AS sold
      FROM event_seats s
      WHERE s.event_id = ${eventId}
        AND (s.status = 'sold' OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()))
      ORDER BY s.section_key, s.row_no, s.seat_no
    `;
    const pick = (sold: boolean) =>
      rows.filter((r) => r.sold === sold).map((r) => [r.section_key, r.row_no, r.seat_no] as [string, number, number]);
    return ok({ sold: pick(true), held: pick(false) });
  },

  myHold: async (customerId: number, eventId: number) => ok(await holdView(sql, eventId, customerId)),

  /**
   * POST /concerts/:id/seats/hold { seats } — ganti seluruh hold customer untuk event ini (belum jadi order) dengan
   * kursi yang diminta, berlaku 10 menit. Kursi kosong = lepas semua. Semua kursi satu kategori seat yang sedang
   * dijual, maksimal 4. Satu kursi diminta dua orang bersamaan: hanya satu INSERT yang lolos (PK), yang lain 409.
   */
  async hold(customerId: number, eventId: number, refs: SeatRef[]): Promise<Result<HoldView>> {
    if (refs.length > MAX_TICKETS_PER_ORDER)
      return fail(400, `at most ${MAX_TICKETS_PER_ORDER} seats per order`, "INVALID_QUANTITY");
    const uniq = new Set(refs.map((r) => posKey(r.section, r.row, r.seat)));
    if (uniq.size !== refs.length) return fail(400, "seats: duplicate seat", "VALIDATION_ERROR", { field: "seats" });
    return rollbackOnFail(() =>
      sql.begin(async (tx): Promise<Result<HoldView>> => {
        await tx`DELETE FROM seat_holds WHERE event_id = ${eventId} AND customer_id = ${customerId} AND order_id IS NULL`;
        if (!refs.length) return ok({ category_id: null, expires_at: null, seats: [] });
        const seats = await seatsByRef(tx, eventId, refs);
        if (!seats) return fail(404, "seat not found");
        const cats = new Set(seats.map((s) => s.ticket_category_id));
        if (cats.size !== 1) return fail(400, "seats must be in one ticket category", "VALIDATION_ERROR", { field: "seats" });
        const open = await saleOpen(tx, eventId, [...cats][0]);
        if (!open.ok) return open;
        const sold = seats.filter((s) => s.status === "sold").map(refOf);
        if (sold.length) return fail(409, "seat is no longer available", "SEAT_TAKEN", { seats: sold });
        const ids = seats.map((s) => s.id);
        // hold kedaluwarsa milik siapa pun dibersihkan dulu, lalu klaim; konflik = kursi sedang ditahan orang lain
        await tx`DELETE FROM seat_holds WHERE seat_id IN ${tx(ids)} AND expires_at <= now()`;
        const won = await tx<{ seat_id: number }[]>`
          INSERT INTO seat_holds (seat_id, event_id, customer_id, expires_at)
          SELECT unnest(${ids}::bigint[]), ${eventId}, ${customerId}, now() + make_interval(mins => ${HOLD_MINUTES})
          ON CONFLICT (seat_id) DO NOTHING
          RETURNING seat_id::int
        `;
        if (won.length !== ids.length) {
          const got = new Set(won.map((w) => w.seat_id));
          throw new SeatRollback(
            fail(409, "seat is held by someone else", "SEAT_TAKEN", { seats: seats.filter((s) => !got.has(s.id)).map(refOf) })
          );
        }
        return ok(await holdView(tx, eventId, customerId));
      })
    );
  },

  release: async (customerId: number, eventId: number) => {
    await sql`DELETE FROM seat_holds WHERE event_id = ${eventId} AND customer_id = ${customerId} AND order_id IS NULL`;
    return ok({ released: true });
  },
};

/**
 * Dipakai reserveOrder (POST /orders) untuk kategori seat: kursi yang dikirim harus PERSIS kursi yang sedang
 * ditahan customer (belum kedaluwarsa, belum jadi order) di kategori ini. Hold lalu diikat ke order; masa berlaku
 * order = hold paling cepat habis. Hasil: id kursi sesuai urutan `refs` (pemegang tiket ke-n = kursi ke-n).
 */
export async function claimHeldSeats(
  tx: Tx,
  customerId: number,
  eventId: number,
  categoryId: number,
  refs: SeatRef[]
): Promise<Result<{ seatIds: number[]; expiresAt: Date }>> {
  const seats = await seatsByRef(tx, eventId, refs);
  if (!seats) return fail(404, "seat not found");
  if (seats.some((s) => s.ticket_category_id !== categoryId))
    return fail(400, "seats do not belong to this ticket category", "VALIDATION_ERROR", { field: "seats" });
  const ids = seats.map((s) => s.id);
  const holds = await tx<{ seat_id: number; expires_at: Date }[]>`
    SELECT seat_id::int, expires_at FROM seat_holds
    WHERE seat_id IN ${tx(ids)} AND customer_id = ${customerId} AND order_id IS NULL AND expires_at > now()
    FOR UPDATE
  `;
  if (holds.length !== ids.length || seats.some((s) => s.status === "sold"))
    return fail(409, "seat hold has expired, choose your seats again", "SEAT_HOLD_EXPIRED");
  const expiresAt = holds.reduce((m, h) => (h.expires_at < m ? h.expires_at : m), holds[0].expires_at);
  return ok({ seatIds: ids, expiresAt });
}

/** Ikat hold ke order (setelah order dibuat). */
export const attachHolds = (tx: Tx, orderId: number, seatIds: number[]) =>
  tx`UPDATE seat_holds SET order_id = ${orderId} WHERE seat_id IN ${tx(seatIds)}`;

/** Lepas kursi order yang batal/ditolak (kuota lepas bersamaan). */
export const releaseOrderSeats = (db: Db, orderId: number) => db`DELETE FROM seat_holds WHERE order_id = ${orderId}`;

/** Refund: kursi terjual kembali tersedia. */
export const unsellOrderSeats = (db: Db, orderId: number) =>
  db`UPDATE event_seats SET status = 'available', order_id = NULL WHERE order_id = ${orderId}`;

/**
 * Cek ketat sebelum pelunasan oleh customer/EO (simulasi, verifikasi manual): semua kursi order masih ditahan untuk
 * order ini dan belum kedaluwarsa. Order tanpa kursi -> ok.
 */
export async function seatHoldValid(tx: Tx, orderId: number): Promise<Result<null>> {
  const [r] = await tx<{ seats: number; valid: number }[]>`
    SELECT COUNT(*)::int AS seats,
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM seat_holds h WHERE h.seat_id = oh.seat_id AND h.order_id = ${orderId} AND h.expires_at > now()
           ))::int AS valid
    FROM order_holders oh WHERE oh.order_id = ${orderId} AND oh.seat_id IS NOT NULL
  `;
  if (r.seats > 0 && r.valid !== r.seats)
    return fail(409, "seat hold has expired, choose your seats again", "SEAT_HOLD_EXPIRED");
  return ok(null);
}

/**
 * Pembayaran terlambat (order expired): kursi order masih bisa diambil ulang bila belum terjual ke order lain dan
 * tidak sedang ditahan pihak lain. Kategori per section -> true. Kursi dikunci sampai transaksi selesai.
 */
export async function seatsReclaimable(tx: Tx, orderId: number): Promise<boolean> {
  const [o] = await tx<{ quantity: number; selection_mode: string }[]>`
    SELECT o.quantity, tc.selection_mode FROM orders o JOIN ticket_categories tc ON tc.id = o.ticket_category_id
    WHERE o.id = ${orderId}
  `;
  if (o?.selection_mode !== "seat") return true;
  const rows = await tx<{ seat_id: number }[]>`
    SELECT seat_id::int FROM order_holders WHERE order_id = ${orderId} AND seat_id IS NOT NULL
  `;
  // kursi yang dihapus karena mapping berubah membuat seat_id pemegang NULL -> tidak bisa diambil ulang
  if (rows.length !== o.quantity) return false;
  const ids = rows.map((r) => r.seat_id);
  const [clash] = await tx<{ id: number }[]>`
    SELECT s.id FROM event_seats s
    WHERE s.id IN ${tx(ids)}
      AND ((s.status = 'sold' AND s.order_id IS DISTINCT FROM ${orderId})
        OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()
                   AND (h.order_id IS NULL OR h.order_id <> ${orderId})))
    FOR UPDATE OF s
  `;
  return !clash;
}

/**
 * Dipanggil markOrderPaid: kursi order jadi sold & hold dihapus. Kursi yang sudah terjual ke order lain atau
 * sedang ditahan orang lain -> lempar (pelunasan dibatalkan seluruhnya). Hasil: seat_id per posisi pemegang.
 */
export async function sellOrderSeats(tx: Tx, orderId: number): Promise<Map<number, number>> {
  const rows = await tx<{ position: number; seat_id: number }[]>`
    SELECT position, seat_id::int FROM order_holders WHERE order_id = ${orderId} AND seat_id IS NOT NULL ORDER BY position
  `;
  if (!rows.length) return new Map();
  const ids = rows.map((r) => r.seat_id);
  const [clash] = await tx<{ id: number }[]>`
    SELECT s.id FROM event_seats s
    WHERE s.id IN ${tx(ids)}
      AND ((s.status = 'sold' AND s.order_id <> ${orderId})
        OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()
                   AND (h.order_id IS NULL OR h.order_id <> ${orderId})))
    FOR UPDATE OF s
  `;
  if (clash) throw new Error(`seat ${clash.id} of order ${orderId} is no longer available`);
  await tx`UPDATE event_seats SET status = 'sold', order_id = ${orderId} WHERE id IN ${tx(ids)}`;
  await tx`DELETE FROM seat_holds WHERE seat_id IN ${tx(ids)}`;
  return new Map(rows.map((r) => [r.position, r.seat_id]));
}
