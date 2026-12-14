import type { z } from "zod";
import type { Sql, TransactionSql } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { BackstageActor } from "../../middleware/auth.middleware";
import type { eventSchema, ticketCategorySchema, artistSchema, termsSchema } from "./backoffice.schema";
import { verifyQr } from "../../utils/ticket-signing";
import { notificationService } from "../notification/notification.service";
import { queueOrderEmail } from "../notification/email.service";
import { expireAll, expireByCategory, expireByEvent, expireOrder } from "../../utils/order-expiry";
import { withMaskedNik } from "../../utils/buyer-data";
import { markOrderPaid } from "../../utils/order-payment";
import { activePendingSql, categoryStatesSql, remainingQuotaSql } from "../../utils/quota";
import {
  categoryStatus,
  eventStatusOf,
  type CategorySalesStatus,
  type CategoryState,
  type SalesStatus,
} from "../../utils/sales-status";
import { officialOrganizerId } from "../../utils/official";
import type { RefundReason } from "../payment/payment.service";
import { releaseOrderSeats, resyncEventSeats, rollbackOnFail, seatHoldValid, SeatRollback, unsellOrderSeats } from "../venue/seat.service";
import { parseTerms, termsToHtml, type TermsGroup } from "../../utils/terms";
import { parseSeatmap, seatmapColumn, type Seatmap } from "../../utils/seatmap";

// Backstage (PLAN-v3 §3.2): satu service untuk EO dan admin.
//   EO    : hanya event/artis/order miliknya (organizer_id = dirinya). Milik EO lain -> 403 NOT_OWNER.
//   admin : semua EO; opsional filter ?organizer_id=; membuat atas nama EO mana pun (default Wavy Official).
// Dipasang di /api/v1/backstage (backstageAuth) dan /api/v1/admin (alias lama, admin saja).

type Actor = BackstageActor;
type Tx = TransactionSql<any>;
type Db = Sql<any> | Tx;

type EventRow = {
  id: number;
  organizer_id: number;
  artist_id: number;
  created_by: number | null;
  title: string;
  category: string;
  event_type: string;
  venue: string;
  date: Date;
  end_date: Date | null;
  poster_url: string;
  banner_url: string;
  description: string;
  status: string;
  seatmap: string;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
  terms: unknown;
};
type CategoryRow = {
  id: number;
  event_id: number;
  name: string;
  price: number;
  quota: number;
  sold: number;
  benefits: string;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
  is_active: boolean;
  selection_mode: "section" | "seat";
};
type ArtistRow = { id: number; organizer_id: number; name: string; genre: string; photo_url: string; bio: string };
type OrderRow = {
  id: number;
  customer_id: number;
  event_id: number;
  ticket_category_id: number;
  quantity: number;
  total_price: number;
  status: string;
  expires_at: Date;
  created_at: Date;
};
type ScannedTicket = {
  id: number;
  code: string;
  order_id: number;
  event_id: number;
  title: string;
  date: Date;
  venue: string;
  category_name: string | null;
  owner_name: string | null;
  holder_name: string;
  seat_section: string | null;
  seat_row: number | null;
  seat_number: number | null;
};
type EventInput = z.output<typeof eventSchema>;
type CategoryInput = z.output<typeof ticketCategorySchema>;
type ArtistInput = z.output<typeof artistSchema>;
type TermsInput = z.output<typeof termsSchema>["terms"];

const toDate = (v: string | null | undefined) => (v ? new Date(v) : null);
const MAX_IMAGES = 20;

// ---------------------------------------------------------------------------
// Kepemilikan
// ---------------------------------------------------------------------------

// Filter SQL untuk tabel events ber-alias `e`.
const ownerScope = (actor: Actor, organizerId?: number) =>
  actor.role === "organizer"
    ? sql`AND e.organizer_id = ${actor.organizerId}`
    : organizerId !== undefined
      ? sql`AND e.organizer_id = ${organizerId}`
      : sql``;

const owns = (actor: Actor, organizerId: number) => actor.role === "admin" || actor.organizerId === organizerId;
const notOwner = () => fail(403, "this resource belongs to another organizer", "NOT_OWNER");

export async function eventFor(actor: Actor, id: number, db: Db = sql, lock = false): Promise<Result<EventRow>> {
  if (!Number.isInteger(id)) return fail(404, "event not found");
  const [e] = await db<EventRow[]>`SELECT * FROM events WHERE id = ${id} ${lock ? db`FOR UPDATE` : db``}`;
  if (!e) return fail(404, "event not found");
  if (!owns(actor, e.organizer_id)) return notOwner();
  return ok(e);
}

async function categoryFor(actor: Actor, id: number, db: Db = sql, lock = false) {
  if (!Number.isInteger(id)) return fail(404, "ticket category not found");
  const [cat] = await db<(CategoryRow & { organizer_id: number; event_date: Date })[]>`
    SELECT tc.*, e.organizer_id, e.date AS event_date
    FROM ticket_categories tc JOIN events e ON e.id = tc.event_id
    WHERE tc.id = ${id} ${lock ? db`FOR UPDATE OF tc` : db``}
  `;
  if (!cat) return fail(404, "ticket category not found");
  if (!owns(actor, cat.organizer_id)) return notOwner();
  return ok(cat);
}

// EO pemilik untuk data baru: EO = dirinya; admin = organizer_id yang dikirim (harus aktif) atau Wavy Official.
async function targetOrganizer(actor: Actor, requested?: number): Promise<Result<number>> {
  if (actor.role === "organizer") return ok(actor.organizerId);
  if (requested === undefined) return ok(await officialOrganizerId(sql));
  const [o] = await sql<{ status: string }[]>`SELECT status FROM organizers WHERE id = ${requested}`;
  if (!o) return fail(400, "organizer_id: organizer not found", "VALIDATION_ERROR", { field: "organizer_id" });
  if (o.status !== "active") return fail(409, "organizer is not active", "ORGANIZER_SUSPENDED", { status: o.status });
  return ok(requested);
}

async function artistOf(organizerId: number, id: number) {
  const [a] = await sql<{ id: number }[]>`SELECT id FROM artists WHERE id = ${id} AND organizer_id = ${organizerId}`;
  return !!a;
}

// ---------------------------------------------------------------------------
// Validasi tanggal
// ---------------------------------------------------------------------------

// Validasi tanggal penjualan terhadap tanggal event (dipakai juga oleh updateEvent setelah merge).
export const salesWindowError = (date: Date, start: Date | null, end: Date | null): string | null => {
  if (start && end && end <= start) return "sales_end_at must be after sales_start_at";
  if (end && end > date) return "sales_end_at must not be after the event date";
  if (start && start >= date) return "sales_start_at must be before the event date";
  return null;
};

// ---------------------------------------------------------------------------
// Query bersama
// ---------------------------------------------------------------------------

type EventStats = {
  artist_name: string | null;
  organizer_name: string;
  total_quota: number;
  total_sold: number;
  total_pending: number;
  total_remaining: number;
  category_count: number;
  active_category_count: number;
};
type EventListRow = Omit<EventRow, "terms" | "seatmap"> &
  EventStats & { db_now: Date; cats: CategoryState[]; checked_in: number; image_count: number };
export type EventTab = "upcoming" | "ended" | "draft";
type EventFilters = { id?: number; tab?: EventTab; q?: string; organizerId?: number };

// Event dianggap selesai 24 jam setelah `date` (event belum punya jam selesai; PLAN-v3 §7.3).
const endedSql = sql`(e.date + interval '1 day' < now())`;

const selectEvents = (actor: Actor, f: EventFilters) => sql<EventListRow[]>`
  SELECT e.id, e.organizer_id, e.artist_id, e.created_by, e.title, e.category, e.event_type, e.venue, e.date, e.end_date, e.poster_url,
    e.banner_url, e.description, e.status, e.sales_start_at, e.sales_end_at, e.created_at, e.updated_at,
    a.name AS artist_name, o.name AS organizer_name, now() AS db_now,
    ${categoryStatesSql(sql)} AS cats,
    COALESCE(s.total_quota, 0)::int AS total_quota,
    COALESCE(s.total_sold, 0)::int AS total_sold,
    COALESCE(s.total_pending, 0)::int AS total_pending,
    COALESCE(s.total_remaining, 0)::int AS total_remaining,
    COALESCE(s.category_count, 0)::int AS category_count,
    COALESCE(s.active_category_count, 0)::int AS active_category_count,
    (SELECT COUNT(*) FROM tickets t JOIN orders ord ON ord.id = t.order_id
      WHERE ord.event_id = e.id AND t.is_scanned)::int AS checked_in,
    (SELECT COUNT(*) FROM event_images ei WHERE ei.event_id = e.id)::int AS image_count
  FROM events e
  JOIN organizers o ON o.id = e.organizer_id
  LEFT JOIN artists a ON a.id = e.artist_id
  LEFT JOIN LATERAL (
    SELECT SUM(x.quota) AS total_quota, SUM(x.sold) AS total_sold,
           SUM(x.pending) AS total_pending, SUM(x.remaining) AS total_remaining,
           COUNT(*) AS category_count, COUNT(*) FILTER (WHERE x.is_active) AS active_category_count
    FROM (
      SELECT tc.quota, tc.sold, tc.is_active, ${activePendingSql(sql)} AS pending, ${remainingQuotaSql(sql)} AS remaining
      FROM ticket_categories tc WHERE tc.event_id = e.id
    ) x
  ) s ON true
  WHERE true ${ownerScope(actor, f.organizerId)}
    ${f.id !== undefined ? sql`AND e.id = ${f.id}` : sql``}
    ${f.tab === "draft" ? sql`AND e.status = 'draft'` : sql``}
    ${f.tab === "upcoming" ? sql`AND e.status <> 'draft' AND NOT ${endedSql}` : sql``}
    ${f.tab === "ended" ? sql`AND e.status <> 'draft' AND ${endedSql}` : sql``}
    ${f.q ? sql`AND (e.title ILIKE ${`%${f.q}%`} OR e.venue ILIKE ${`%${f.q}%`} OR a.name ILIKE ${`%${f.q}%`})` : sql``}
  ORDER BY ${f.tab === "upcoming" ? sql`e.date ASC, e.id ASC` : f.tab === "ended" ? sql`e.date DESC, e.id DESC` : sql`e.id DESC`}
`;

const withSalesStatus = ({ db_now, cats, ...row }: EventListRow) => ({
  ...row,
  ended: new Date(row.date).getTime() + 86_400_000 < new Date(db_now).getTime(),
  sales_status: eventStatusOf(row, cats, db_now).sales_status as SalesStatus,
});

type OrderListRow = OrderRow & {
  id_number: string;
  paid_at: Date | null;
  event_title: string;
  organizer_id: number;
  organizer_name: string;
  category_name: string | null;
  customer_name: string | null;
  customer_email: string | null;
  verified_by_name: string | null;
};
type OrderFilters = { status?: string; eventId?: number; id?: number; organizerId?: number; q?: string };

// Satu bentuk baris order untuk list, detail, export, dan recent_orders dashboard.
// NIK pemesan selalu ter-mask (EO/admin tidak butuh NIK utuh; export tidak memuat NIK sama sekali).
export const selectOrders = async (actor: Actor, f: OrderFilters, limit?: number): Promise<OrderListRow[]> =>
  (await selectOrderRows(actor, f, limit)).map(withMaskedNik);

const selectOrderRows = (actor: Actor, f: OrderFilters, limit?: number) => sql<OrderListRow[]>`
  SELECT o.*, e.title AS event_title, e.organizer_id, org.name AS organizer_name, tc.name AS category_name,
    c.name AS customer_name, c.email AS customer_email,
    COALESCE(va.name, vo.name) AS verified_by_name
  FROM orders o
  JOIN events e ON e.id = o.event_id
  JOIN organizers org ON org.id = e.organizer_id
  LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
  LEFT JOIN customers c ON c.id = o.customer_id
  LEFT JOIN admins va ON va.id = o.verified_by
  LEFT JOIN organizers vo ON vo.id = o.verified_by_organizer
  WHERE true ${ownerScope(actor, f.organizerId)}
    ${f.status ? sql`AND o.status = ${f.status}` : sql``}
    ${f.eventId !== undefined ? sql`AND o.event_id = ${f.eventId}` : sql``}
    ${f.id !== undefined ? sql`AND o.id = ${f.id}` : sql``}
    ${f.q ? sql`AND (o.full_name ILIKE ${`%${f.q}%`} OR o.email ILIKE ${`%${f.q}%`} OR c.email ILIKE ${`%${f.q}%`} OR o.id::text = ${f.q})` : sql``}
  ORDER BY o.created_at DESC NULLS LAST, o.id DESC
  ${limit ? sql`LIMIT ${limit}` : sql``}
`;

type RefundRequiredRow = {
  id: number; // payment_refunds.id
  order_id: number;
  event_id: number;
  event_title: string;
  category_name: string | null;
  quantity: number;
  total_price: string;
  full_name: string;
  email: string;
  phone: string;
  status: string;
  reason: RefundReason;
  amount: string;
  created_at: Date;
  payment_ref: string;
  transaction_id: string | null;
  payment_type: string | null;
};

type DashScope = { eventId?: number; organizerId?: number };
// Filter dashboard; semua query dashboard memakai alias `e` untuk events.
const dashScope = (actor: Actor, s: DashScope) =>
  sql`${ownerScope(actor, s.organizerId)} ${s.eventId === undefined ? sql`` : sql`AND e.id = ${s.eventId}`}`;

const plainText = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim();

export const backofficeService = {
  // ---------- Events ----------

  async listEvents(actor: Actor, f: Omit<EventFilters, "id"> = {}) {
    return ok((await selectEvents(actor, f)).map(withSalesStatus));
  },

  async getEvent(actor: Actor, id: number) {
    const access = await eventFor(actor, id);
    if (!access.ok) return access;
    const [row] = await selectEvents(actor, { id });
    const event = withSalesStatus(row);
    const categories = await sql<(CategoryRow & { pending: number; remaining: number })[]>`
      SELECT tc.*, ${activePendingSql(sql)} AS pending, ${remainingQuotaSql(sql)} AS remaining
      FROM ticket_categories tc WHERE tc.event_id = ${id}
      ORDER BY tc.id
    `;
    const now = new Date(row.db_now);
    const ticket_categories = categories.map((c) => ({
      ...c,
      sales_status: categoryStatus(event, c, c.remaining, now) as CategorySalesStatus,
    }));
    const gallery = await sql<{ id: number; url: string; sort_order: number }[]>`
      SELECT id, url, sort_order FROM event_images WHERE event_id = ${id} ORDER BY sort_order, id
    `;
    const lineup = await sql<{ id: number; name: string; genre: string; photo_url: string }[]>`
      SELECT a.id, a.name, a.genre, a.photo_url FROM event_lineup l JOIN artists a ON a.id = l.artist_id
      WHERE l.event_id = ${id} ORDER BY l.sort_order, l.id
    `;
    const terms = parseTerms(access.data.terms);
    return ok({
      ...event,
      ticket_categories,
      gallery,
      lineup,
      terms,
      terms_conditions: termsToHtml(terms),
      seatmap: parseSeatmap(access.data.seatmap),
    });
  },

  async createEvent(actor: Actor, input: EventInput) {
    const windowError = salesWindowError(new Date(input.date), toDate(input.sales_start_at), toDate(input.sales_end_at));
    if (windowError) return fail(400, windowError, "VALIDATION_ERROR");
    const org = await targetOrganizer(actor, input.organizer_id);
    if (!org.ok) return org;
    if (!(await artistOf(org.data, input.artist_id)))
      return fail(400, "artist_id: artist not found for this organizer", "VALIDATION_ERROR", { field: "artist_id" });
    const [event] = await sql<EventRow[]>`
      INSERT INTO events (organizer_id, created_by, artist_id, title, category, event_type, venue, date, end_date, poster_url,
                          banner_url, description, sales_start_at, sales_end_at)
      VALUES (${org.data}, ${actor.role === "admin" ? actor.id : null}, ${input.artist_id}, ${input.title}, ${input.category},
              ${input.event_type ?? "lainnya"}, ${input.venue}, ${new Date(input.date)}, ${toDate(input.end_date)}, ${input.poster_url}, ${input.banner_url ?? ""}, ${input.description},
              ${toDate(input.sales_start_at)}, ${toDate(input.sales_end_at)})
      RETURNING *
    `;
    return ok(event);
  },

  async updateEvent(actor: Actor, id: number, input: EventInput) {
    const access = await eventFor(actor, id);
    if (!access.ok) return access;
    const current = access.data;
    if (input.organizer_id !== undefined && input.organizer_id !== current.organizer_id)
      return fail(400, "organizer_id cannot be changed", "VALIDATION_ERROR", { field: "organizer_id" });

    // field tenggat yang tidak dikirim dipertahankan; null berarti dihapus
    const salesStart = input.sales_start_at === undefined ? current.sales_start_at : toDate(input.sales_start_at);
    const salesEnd = input.sales_end_at === undefined ? current.sales_end_at : toDate(input.sales_end_at);
    const windowError = salesWindowError(new Date(input.date), salesStart, salesEnd);
    if (windowError) return fail(400, windowError, "VALIDATION_ERROR");
    // jam selesai yang tidak dikirim dipertahankan, tapi harus tetap setelah jam mulai yang baru
    const endDate = input.end_date === undefined ? current.end_date : toDate(input.end_date);
    if (endDate && endDate <= new Date(input.date))
      return fail(400, "end_date must be after the event date", "VALIDATION_ERROR", { field: "end_date" });
    if (!(await artistOf(current.organizer_id, input.artist_id)))
      return fail(400, "artist_id: artist not found for this organizer", "VALIDATION_ERROR", { field: "artist_id" });
    const [badCat] = await sql<{ name: string }[]>`
      SELECT name FROM ticket_categories
      WHERE event_id = ${id} AND (sales_end_at > ${new Date(input.date)} OR sales_start_at >= ${new Date(input.date)})
      LIMIT 1
    `;
    if (badCat)
      return fail(400, `ticket category "${badCat.name}" sells after the new event date`, "VALIDATION_ERROR", { field: "date" });

    const [event] = await sql<EventRow[]>`
      UPDATE events SET artist_id = ${input.artist_id}, title = ${input.title}, category = ${input.category},
        event_type = ${input.event_type ?? current.event_type}, venue = ${input.venue}, date = ${new Date(input.date)}, end_date = ${endDate}, poster_url = ${input.poster_url},
        banner_url = ${input.banner_url ?? current.banner_url}, description = ${input.description},
        sales_start_at = ${salesStart}, sales_end_at = ${salesEnd}, updated_at = now()
      WHERE id = ${id}
      RETURNING *
    `;
    return ok(event);
  },

  async deleteEvent(actor: Actor, id: number) {
    return sql.begin(async (tx): Promise<Result<{ message: string }>> => {
      const access = await eventFor(actor, id, tx, true);
      if (!access.ok) return access;
      // order (status apa pun) adalah riwayat transaksi: event-nya tidak boleh hilang
      const [hasOrders] = await tx`SELECT 1 FROM orders WHERE event_id = ${id} LIMIT 1`;
      if (hasOrders) return fail(409, "event already has orders and cannot be deleted", "EVENT_HAS_ORDERS");
      // baris turunan tanpa order dibersihkan dulu supaya FK tidak memicu 500
      // (galeri, line up, penugasan staff, scan_conflicts ikut CASCADE)
      await tx`DELETE FROM notify_requests WHERE event_id = ${id}`;
      await tx`DELETE FROM reviews WHERE event_id = ${id}`;
      await tx`DELETE FROM ticket_categories WHERE event_id = ${id}`;
      await tx`DELETE FROM events WHERE id = ${id}`;
      return ok({ message: "event deleted" });
    });
  },

  async closeSales(actor: Actor, id: number) {
    const access = await eventFor(actor, id);
    if (!access.ok) return access;
    const [event] = await sql<EventRow[]>`UPDATE events SET status = 'closed', updated_at = now() WHERE id = ${id} RETURNING *`;
    return ok(event);
  },

  // "Buka lagi": hanya event yang ditutup (closed). Status penjualan setelahnya tetap dihitung
  // dari tenggat & kuota (PRD §4.1), jadi event yang lewat sales_end_at tetap tertutup bagi customer.
  async reopenSales(actor: Actor, id: number) {
    const access = await eventFor(actor, id);
    if (!access.ok) return access;
    const [event] = await sql<EventRow[]>`
      UPDATE events SET status = 'published', updated_at = now()
      WHERE id = ${id} AND status = 'closed'
        AND EXISTS (SELECT 1 FROM ticket_categories tc WHERE tc.event_id = events.id AND tc.is_active)
      RETURNING *
    `;
    if (event) return ok(event);
    if (access.data.status !== "closed") return fail(409, "only closed events can be reopened", "EVENT_NOT_CLOSED");
    return fail(400, "add at least one active ticket category before reopening", "NO_TICKET_CATEGORY");
  },

  // Syarat publish (PLAN-v3 §1.3): deskripsi tidak kosong DAN >= 1 kategori aktif; dicek di SQL yang sama dengan UPDATE.
  async publishEvent(actor: Actor, id: number) {
    const access = await eventFor(actor, id);
    if (!access.ok) return access;
    if (!plainText(access.data.description)) return fail(400, "add a description before publishing", "DESCRIPTION_REQUIRED");
    const [event] = await sql<EventRow[]>`
      UPDATE events SET status = 'published', updated_at = now()
      WHERE id = ${id} AND btrim(description) <> ''
        AND EXISTS (SELECT 1 FROM ticket_categories tc WHERE tc.event_id = events.id AND tc.is_active)
      RETURNING *
    `;
    if (!event) return fail(400, "add at least one active ticket category before publishing", "NO_TICKET_CATEGORY");
    const followers = await sql<{ customer_id: number }[]>`
      SELECT customer_id FROM favorite_artists WHERE artist_id = ${event.artist_id}
      UNION
      SELECT customer_id FROM notify_requests WHERE event_id = ${event.id}
    `;
    await notificationService.notifyMany(
      followers.map((f) => f.customer_id),
      `Event baru: ${event.title}`,
      `Tiket ${event.title} sudah dibuka di Wavy.`
    );
    return ok(event);
  },

  // ---------- Konten event: galeri, S&K, line up ----------

  async listImages(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    return ok(
      await sql<{ id: number; url: string; sort_order: number }[]>`
        SELECT id, url, sort_order FROM event_images WHERE event_id = ${eventId} ORDER BY sort_order, id
      `
    );
  },

  async addImage(actor: Actor, eventId: number, url: string) {
    return sql.begin(async (tx): Promise<Result<{ id: number; url: string; sort_order: number }>> => {
      const access = await eventFor(actor, eventId, tx, true); // lock event: dua upload bersamaan tidak berebut sort_order
      if (!access.ok) return access;
      const [{ n, next }] = await tx<{ n: number; next: number }[]>`
        SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order) + 1, 0)::int AS next FROM event_images WHERE event_id = ${eventId}
      `;
      if (n >= MAX_IMAGES) return fail(400, `gallery is limited to ${MAX_IMAGES} images`, "VALIDATION_ERROR");
      const [img] = await tx<{ id: number; url: string; sort_order: number }[]>`
        INSERT INTO event_images (event_id, url, sort_order) VALUES (${eventId}, ${url}, ${next})
        RETURNING id, url, sort_order
      `;
      return ok(img);
    });
  },

  async deleteImage(actor: Actor, imageId: number) {
    return sql.begin(async (tx): Promise<Result<{ message: string }>> => {
      const [img] = await tx<{ event_id: number }[]>`SELECT event_id FROM event_images WHERE id = ${imageId}`;
      if (!img) return fail(404, "image not found");
      const access = await eventFor(actor, img.event_id, tx, true);
      if (!access.ok) return access;
      await tx`DELETE FROM event_images WHERE id = ${imageId}`;
      await compactImages(tx, img.event_id);
      return ok({ message: "image deleted" });
    });
  },

  // ids = urutan baru, wajib berisi tepat semua gambar event itu
  async reorderImages(actor: Actor, eventId: number, ids: number[]) {
    return sql.begin(async (tx): Promise<Result<{ id: number; url: string; sort_order: number }[]>> => {
      const access = await eventFor(actor, eventId, tx, true);
      if (!access.ok) return access;
      const current = (await tx<{ id: number }[]>`SELECT id FROM event_images WHERE event_id = ${eventId}`).map((r) => r.id);
      const same = current.length === ids.length && new Set(ids).size === ids.length && ids.every((i) => current.includes(i));
      if (!same) return fail(400, "ids must list every image of this event exactly once", "VALIDATION_ERROR", { field: "ids" });
      await tx`SET CONSTRAINTS event_images_event_order_key DEFERRED`;
      for (const [i, id] of ids.entries()) await tx`UPDATE event_images SET sort_order = ${i} WHERE id = ${id}`;
      return ok(
        await tx<{ id: number; url: string; sort_order: number }[]>`
          SELECT id, url, sort_order FROM event_images WHERE event_id = ${eventId} ORDER BY sort_order
        `
      );
    });
  },

  async setTerms(actor: Actor, eventId: number, terms: TermsInput) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const clean: TermsGroup[] = parseTerms(terms);
    await sql`UPDATE events SET terms = ${sql.json(clean)}, updated_at = now() WHERE id = ${eventId}`;
    return ok({ terms: clean, terms_conditions: termsToHtml(clean) });
  },

  async setSeatmap(actor: Actor, eventId: number, input: Seatmap) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const value = seatmapColumn(input);
    await sql`UPDATE events SET seatmap = ${value}, updated_at = now() WHERE id = ${eventId}`;
    return ok({ seatmap: parseSeatmap(value) });
  },

  async setLineup(actor: Actor, eventId: number, artistIds: number[]) {
    return sql.begin(async (tx): Promise<Result<{ id: number; name: string }[]>> => {
      const access = await eventFor(actor, eventId, tx, true);
      if (!access.ok) return access;
      const ids = [...new Set(artistIds)];
      const found = ids.length
        ? await tx<{ id: number }[]>`SELECT id FROM artists WHERE id IN ${tx(ids)} AND organizer_id = ${access.data.organizer_id}`
        : [];
      if (found.length !== ids.length)
        return fail(400, "artist_ids: every artist must belong to the event organizer", "VALIDATION_ERROR", { field: "artist_ids" });
      await tx`DELETE FROM event_lineup WHERE event_id = ${eventId}`;
      for (const [i, artistId] of ids.entries()) {
        await tx`
          INSERT INTO event_lineup (event_id, artist_id, organizer_id, sort_order)
          VALUES (${eventId}, ${artistId}, ${access.data.organizer_id}, ${i})
        `;
      }
      return ok(
        await tx<{ id: number; name: string }[]>`
          SELECT a.id, a.name FROM event_lineup l JOIN artists a ON a.id = l.artist_id
          WHERE l.event_id = ${eventId} ORDER BY l.sort_order
        `
      );
    });
  },

  // ---------- Ticket Categories ----------

  async listCategories(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    return ok(await sql<CategoryRow[]>`SELECT * FROM ticket_categories WHERE event_id = ${eventId} ORDER BY id`);
  },

  async createCategory(actor: Actor, eventId: number, input: CategoryInput) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const start = toDate(input.sales_start_at);
    const end = toDate(input.sales_end_at);
    const windowError = salesWindowError(new Date(access.data.date), start, end);
    if (windowError) return fail(400, windowError, "VALIDATION_ERROR");
    const [dup] = await sql`SELECT 1 FROM ticket_categories WHERE event_id = ${eventId} AND name = ${input.name}`;
    if (dup) return fail(409, "ticket category name already exists in this event", "VALIDATION_ERROR", { field: "name" });
    const [cat] = await sql<CategoryRow[]>`
      INSERT INTO ticket_categories (event_id, name, price, quota, benefits, sales_start_at, sales_end_at, is_active, selection_mode)
      VALUES (${eventId}, ${input.name}, ${input.price}, ${input.quota}, ${input.benefits ?? ""}, ${start}, ${end},
              ${input.is_active ?? true}, ${input.selection_mode ?? "section"})
      RETURNING *
    `;
    return ok(cat);
  },

  async updateCategory(actor: Actor, id: number, input: CategoryInput) {
    // lock kategori (sama dengan POST /orders) supaya reservasi baru tidak menyelip
    // di antara hitung reserved dan update kuota
    return rollbackOnFail(() => sql.begin(async (tx): Promise<Result<CategoryRow>> => {
      const access = await categoryFor(actor, id, tx, true);
      if (!access.ok) return access;
      const cat = access.data;
      const mode = input.selection_mode ?? cat.selection_mode;
      const start = input.sales_start_at === undefined ? cat.sales_start_at : toDate(input.sales_start_at);
      const end = input.sales_end_at === undefined ? cat.sales_end_at : toDate(input.sales_end_at);
      const windowError = salesWindowError(new Date(cat.event_date), start, end);
      if (windowError) return fail(400, windowError, "VALIDATION_ERROR");
      const [dup] = await tx`SELECT 1 FROM ticket_categories WHERE event_id = ${cat.event_id} AND name = ${input.name} AND id <> ${id}`;
      if (dup) return fail(409, "ticket category name already exists in this event", "VALIDATION_ERROR", { field: "name" });
      await expireByCategory(tx, id);
      // reserved = tiket paid + order pending yang belum expired (PRD §4.3)
      const [{ reserved }] = await tx<{ reserved: number }[]>`
        SELECT (tc.sold + ${activePendingSql(tx)})::int AS reserved FROM ticket_categories tc WHERE tc.id = ${id}
      `;
      // tipe pilih (section/kursi) hanya bisa diganti sebelum ada penjualan
      if (mode !== cat.selection_mode && reserved > 0)
        return fail(409, "selection mode cannot change after tickets are sold or reserved", "CATEGORY_HAS_ORDERS");
      // kategori seat: kuota mengikuti jumlah kursi (disetel resyncEventSeats), input kuota diabaikan bila sudah ada kursi
      if (mode === "section" && input.quota < reserved)
        return fail(400, `quota cannot be lower than reserved tickets (${reserved})`, "QUOTA_BELOW_RESERVED");
      await tx`
        UPDATE ticket_categories SET name = ${input.name}, price = ${input.price}, quota = ${input.quota},
          benefits = ${input.benefits ?? cat.benefits}, sales_start_at = ${start}, sales_end_at = ${end},
          is_active = ${input.is_active ?? cat.is_active}, selection_mode = ${mode}
        WHERE id = ${id}
      `;
      if (mode === "seat" || cat.selection_mode === "seat") {
        const synced = await resyncEventSeats(tx, cat.event_id);
        if (!synced.ok) throw new SeatRollback(synced);
      }
      const [updated] = await tx<CategoryRow[]>`SELECT * FROM ticket_categories WHERE id = ${id}`;
      return ok(updated);
    }));
  },

  // Toggle Aktif di tabel kategori. Kategori nonaktif disembunyikan dari pelanggan dan tidak bisa dipesan;
  // order yang sudah ada tidak berubah.
  async setCategoryActive(actor: Actor, id: number, isActive: boolean) {
    return sql.begin(async (tx): Promise<Result<CategoryRow>> => {
      const access = await categoryFor(actor, id, tx, true);
      if (!access.ok) return access;
      const [event] = await tx<{ status: string }[]>`SELECT status FROM events WHERE id = ${access.data.event_id}`;
      if (!isActive && event.status !== "draft") {
        const [{ others }] = await tx<{ others: number }[]>`
          SELECT COUNT(*)::int AS others FROM ticket_categories WHERE event_id = ${access.data.event_id} AND is_active AND id <> ${id}
        `;
        if (others === 0)
          return fail(400, "a published event needs at least one active ticket category", "NO_TICKET_CATEGORY");
      }
      const [updated] = await tx<CategoryRow[]>`UPDATE ticket_categories SET is_active = ${isActive} WHERE id = ${id} RETURNING *`;
      return ok(updated);
    });
  },

  async deleteCategory(actor: Actor, id: number) {
    return sql.begin(async (tx): Promise<Result<{ message: string }>> => {
      const access = await categoryFor(actor, id, tx, true);
      if (!access.ok) return access;
      const [hasOrders] = await tx`SELECT 1 FROM orders WHERE ticket_category_id = ${id} LIMIT 1`;
      if (hasOrders) return fail(409, "ticket category already has orders and cannot be deleted", "CATEGORY_HAS_ORDERS");
      await tx`DELETE FROM ticket_categories WHERE id = ${id}`;
      return ok({ message: "ticket category deleted" });
    });
  },

  // ---------- Artists ----------

  async listArtists(actor: Actor, organizerId?: number) {
    return ok(
      await sql<(ArtistRow & { organizer_name: string; event_count: number })[]>`
        SELECT a.id, a.organizer_id, o.name AS organizer_name, a.name, a.genre, a.photo_url, a.bio,
          (SELECT COUNT(*) FROM events e WHERE e.artist_id = a.id)::int AS event_count
        FROM artists a JOIN organizers o ON o.id = a.organizer_id
        WHERE true
          ${actor.role === "organizer" ? sql`AND a.organizer_id = ${actor.organizerId}` : organizerId !== undefined ? sql`AND a.organizer_id = ${organizerId}` : sql``}
        ORDER BY a.id DESC
      `
    );
  },

  async createArtist(actor: Actor, input: ArtistInput) {
    const org = await targetOrganizer(actor, input.organizer_id);
    if (!org.ok) return org;
    const [artist] = await sql<ArtistRow[]>`
      INSERT INTO artists (organizer_id, name, genre, photo_url, bio)
      VALUES (${org.data}, ${input.name}, ${input.genre}, ${input.photo_url}, ${input.bio})
      RETURNING id, organizer_id, name, genre, photo_url, bio
    `;
    return ok(artist);
  },

  async artistFor(actor: Actor, id: number): Promise<Result<ArtistRow>> {
    const [a] = await sql<ArtistRow[]>`SELECT id, organizer_id, name, genre, photo_url, bio FROM artists WHERE id = ${id}`;
    if (!a) return fail(404, "artist not found");
    if (!owns(actor, a.organizer_id)) return notOwner();
    return ok(a);
  },

  async updateArtist(actor: Actor, id: number, input: ArtistInput) {
    const access = await this.artistFor(actor, id);
    if (!access.ok) return access;
    if (input.organizer_id !== undefined && input.organizer_id !== access.data.organizer_id)
      return fail(400, "organizer_id cannot be changed", "VALIDATION_ERROR", { field: "organizer_id" });
    const [artist] = await sql<ArtistRow[]>`
      UPDATE artists SET name = ${input.name}, genre = ${input.genre}, photo_url = ${input.photo_url}, bio = ${input.bio}
      WHERE id = ${id}
      RETURNING id, organizer_id, name, genre, photo_url, bio
    `;
    return ok(artist);
  },

  async deleteArtist(actor: Actor, id: number) {
    return sql.begin(async (tx): Promise<Result<{ message: string }>> => {
      const [artist] = await tx<{ id: number; organizer_id: number }[]>`SELECT id, organizer_id FROM artists WHERE id = ${id} FOR UPDATE`;
      if (!artist) return fail(404, "artist not found");
      if (!owns(actor, artist.organizer_id)) return notOwner();
      // event menyimpan artist_id / line up; artis yang masih dipakai event tidak boleh hilang
      const [used] = await tx`
        SELECT 1 FROM events WHERE artist_id = ${id} UNION ALL SELECT 1 FROM event_lineup WHERE artist_id = ${id} LIMIT 1
      `;
      if (used) return fail(409, "artist is used by an event and cannot be deleted", "ARTIST_HAS_EVENTS");
      await tx`DELETE FROM favorite_artists WHERE artist_id = ${id}`;
      await tx`DELETE FROM artists WHERE id = ${id}`;
      return ok({ message: "artist deleted" });
    });
  },

  // ---------- Dashboard ----------

  // Tiket terjual, kuota per kategori, check-in, pendapatan. EO: event miliknya; eventId = satu event saja.
  async dashboard(actor: Actor, s: DashScope = {}) {
    if (s.eventId !== undefined) {
      const access = await eventFor(actor, s.eventId);
      if (!access.ok) return access;
      await expireByEvent(sql, s.eventId);
    } else await expireAll(sql);
    const scope = dashScope(actor, s);
    const [revenue] = await sql<{ revenue: number }[]>`
      SELECT COALESCE(SUM(o.total_price), 0)::float8 AS revenue
      FROM orders o JOIN events e ON e.id = o.event_id
      WHERE o.status = 'paid' ${scope}
    `;
    // tiket per kategori; sisa kuota memakai rumus PRD §4.3 (dikurangi pending aktif)
    const per_category = await sql<
      {
        event_id: number;
        event_title: string;
        category_id: number;
        name: string;
        is_active: boolean;
        quota: number;
        sold: number;
        pending: number;
        remaining: number;
        revenue: number;
      }[]
    >`
      SELECT e.id AS event_id, e.title AS event_title, tc.id AS category_id, tc.name, tc.is_active,
        tc.quota::int AS quota, tc.sold::int AS sold,
        ${activePendingSql(sql)} AS pending,
        ${remainingQuotaSql(sql)} AS remaining,
        COALESCE((
          SELECT SUM(o.total_price) FROM orders o
          WHERE o.ticket_category_id = tc.id AND o.status = 'paid'
        ), 0)::float8 AS revenue
      FROM ticket_categories tc JOIN events e ON e.id = tc.event_id
      WHERE true ${scope}
      ORDER BY e.date DESC, e.id DESC, tc.id
    `;
    const [popular] = await sql<{ popular_category: string }[]>`
      SELECT e.category AS popular_category
      FROM orders o JOIN events e ON e.id = o.event_id
      WHERE o.status = 'paid' ${scope}
      GROUP BY e.category
      ORDER BY SUM(o.quantity) DESC
      LIMIT 1
    `;
    const [peak] = await sql<{ peak_purchase_hour: number }[]>`
      SELECT EXTRACT(HOUR FROM o.created_at)::int AS peak_purchase_hour
      FROM orders o JOIN events e ON e.id = o.event_id
      WHERE true ${scope}
      GROUP BY 1
      ORDER BY COUNT(*) DESC
      LIMIT 1
    `;
    // jendela bergulir 7 hari terakhir vs 7 hari sebelumnya, berdasarkan paid_at
    const [trend] = await sql<{ revenue_7d: number; revenue_prev_7d: number; sold_7d: number; sold_prev_7d: number }[]>`
      SELECT
        COALESCE(SUM(o.total_price) FILTER (WHERE o.paid_at > now() - interval '7 days'), 0)::float8 AS revenue_7d,
        COALESCE(SUM(o.total_price) FILTER (WHERE o.paid_at <= now() - interval '7 days'), 0)::float8 AS revenue_prev_7d,
        COALESCE(SUM(o.quantity) FILTER (WHERE o.paid_at > now() - interval '7 days'), 0)::int AS sold_7d,
        COALESCE(SUM(o.quantity) FILTER (WHERE o.paid_at <= now() - interval '7 days'), 0)::int AS sold_prev_7d
      FROM orders o JOIN events e ON e.id = o.event_id
      WHERE o.status = 'paid' AND o.paid_at > now() - interval '14 days' ${scope}
    `;
    const [checked] = await sql<{ checked_in: number; tickets: number }[]>`
      SELECT COUNT(*) FILTER (WHERE t.is_scanned)::int AS checked_in, COUNT(*)::int AS tickets
      FROM tickets t JOIN orders o ON o.id = t.order_id JOIN events e ON e.id = o.event_id
      WHERE true ${scope}
    `;
    const [events] = await sql<{ total: number; published: number; draft: number }[]>`
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE e.status = 'published')::int AS published,
        COUNT(*) FILTER (WHERE e.status = 'draft')::int AS draft
      FROM events e WHERE true ${scope}
    `;
    const recent_orders = await selectOrders(actor, { eventId: s.eventId, organizerId: s.organizerId }, 5);
    // pembayaran Midtrans yang tidak bisa menerbitkan tiket (terlambat / ganda): refund manual (migration 011)
    const refunds_required = await sql<RefundRequiredRow[]>`
      SELECT r.id, r.order_id, o.event_id, e.title AS event_title, tc.name AS category_name, o.quantity, o.total_price,
             o.full_name, o.email, o.phone, o.status, r.reason, r.amount, r.created_at,
             r.payment_ref, r.transaction_id, r.payment_type
      FROM payment_refunds r JOIN orders o ON o.id = r.order_id JOIN events e ON e.id = o.event_id
      LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
      WHERE r.handled_at IS NULL ${scope}
      ORDER BY r.created_at, r.id
    `;

    const sum = (key: "sold" | "pending" | "remaining") => per_category.reduce((n, c) => n + c[key], 0);
    return ok({
      revenue: revenue.revenue,
      ticket_sold: sum("sold"),
      remaining_ticket: sum("remaining"),
      popular_category: popular?.popular_category ?? "",
      peak_purchase_hour: peak?.peak_purchase_hour ?? 0,
      kpi: {
        revenue: revenue.revenue,
        tickets_sold: sum("sold"),
        pending_reserved: sum("pending"),
        checked_in: checked.checked_in,
        tickets_issued: checked.tickets,
        events_total: events.total,
        events_published: events.published,
        events_draft: events.draft,
        ...trend,
      },
      per_category,
      recent_orders,
      refunds_required,
    });
  },

  // Penjualan harian (tanggal Asia/Jakarta) dari order paid berdasarkan paid_at; hari kosong = 0.
  async salesSeries(actor: Actor, days: number, s: DashScope = {}) {
    if (s.eventId !== undefined) {
      const access = await eventFor(actor, s.eventId);
      if (!access.ok) return access;
    }
    const rows = await sql<{ date: string; tickets: number; revenue: number }[]>`
      WITH days AS (
        SELECT generate_series(
          (now() AT TIME ZONE 'Asia/Jakarta')::date - ${days - 1}::int,
          (now() AT TIME ZONE 'Asia/Jakarta')::date,
          interval '1 day'
        )::date AS d
      ),
      paid AS (
        SELECT (o.paid_at AT TIME ZONE 'Asia/Jakarta')::date AS d, o.quantity, o.total_price
        FROM orders o JOIN events e ON e.id = o.event_id
        WHERE o.status = 'paid'
          AND o.paid_at >= ((now() AT TIME ZONE 'Asia/Jakarta')::date - ${days - 1}::int) AT TIME ZONE 'Asia/Jakarta'
          ${dashScope(actor, s)}
      )
      SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
        COALESCE(SUM(paid.quantity), 0)::int AS tickets,
        COALESCE(SUM(paid.total_price), 0)::float8 AS revenue
      FROM days LEFT JOIN paid ON paid.d = days.d
      GROUP BY days.d
      ORDER BY days.d
    `;
    return ok(rows);
  },

  // ---------- Pengunjung (pemilik tiket) ----------

  async eventTickets(actor: Actor, eventId: number, q?: string) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    return ok(
      await sql`
        SELECT t.id, t.code, t.is_scanned, t.scanned_at, t.scanned_device, t.order_id,
          tc.name AS category_name, c.name AS owner_name, c.email AS owner_email,
          COALESCE(sa.name, so.name, ss.name) AS scanned_by_name
        FROM tickets t
        JOIN orders o ON o.id = t.order_id
        JOIN ticket_categories tc ON tc.id = o.ticket_category_id
        JOIN customers c ON c.id = t.owner_id
        LEFT JOIN admins sa ON sa.id = t.scanned_by_admin
        LEFT JOIN organizers so ON so.id = t.scanned_by_organizer
        LEFT JOIN staff ss ON ss.id = t.scanned_by_staff
        WHERE o.event_id = ${eventId}
          ${q ? sql`AND (c.name ILIKE ${`%${q}%`} OR c.email ILIKE ${`%${q}%`} OR t.code ILIKE ${`%${q}%`})` : sql``}
        ORDER BY t.id
      `
    );
  },

  // Statistik pengunjung & check-in per kategori
  async eventVisitorStats(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const per_category = await sql<{ category_id: number; name: string; tickets: number; checked_in: number }[]>`
      SELECT tc.id AS category_id, tc.name,
        COUNT(t.id)::int AS tickets, COUNT(t.id) FILTER (WHERE t.is_scanned)::int AS checked_in
      FROM ticket_categories tc
      LEFT JOIN orders o ON o.ticket_category_id = tc.id AND o.status = 'paid'
      LEFT JOIN tickets t ON t.order_id = o.id
      WHERE tc.event_id = ${eventId}
      GROUP BY tc.id ORDER BY tc.id
    `;
    const per_hour = await sql<{ hour: string; checked_in: number }[]>`
      SELECT to_char(date_trunc('hour', t.scanned_at AT TIME ZONE 'Asia/Jakarta'), 'YYYY-MM-DD"T"HH24:00') AS hour,
        COUNT(*)::int AS checked_in
      FROM tickets t JOIN orders o ON o.id = t.order_id
      WHERE o.event_id = ${eventId} AND t.is_scanned
      GROUP BY 1 ORDER BY 1
    `;
    const [buyers] = await sql<{ buyers: number }[]>`
      SELECT COUNT(DISTINCT t.owner_id)::int AS buyers FROM tickets t JOIN orders o ON o.id = t.order_id WHERE o.event_id = ${eventId}
    `;
    const tickets = per_category.reduce((n, c) => n + c.tickets, 0);
    const checked_in = per_category.reduce((n, c) => n + c.checked_in, 0);
    return ok({ tickets, checked_in, not_checked_in: tickets - checked_in, owners: buyers.buyers, per_category, per_hour });
  },

  // ---------- Orders ----------

  async listOrders(actor: Actor, filters: OrderFilters = {}) {
    if (filters.eventId !== undefined) {
      const access = await eventFor(actor, filters.eventId);
      if (!access.ok) return access;
    }
    await expireAll(sql);
    return ok(await selectOrders(actor, filters));
  },

  async orderFor(actor: Actor, id: number, db: Db = sql) {
    const [o] = await db<{ organizer_id: number }[]>`
      SELECT e.organizer_id FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = ${id}
    `;
    if (!o) return fail(404, "order not found");
    if (!owns(actor, o.organizer_id)) return notOwner();
    return ok(o);
  },

  async getOrder(actor: Actor, id: number) {
    const access = await this.orderFor(actor, id);
    if (!access.ok) return access;
    await expireOrder(sql, id);
    const [order] = await selectOrders(actor, { id });
    const tickets = await sql<{ id: number; code: string; is_scanned: boolean; holder_name: string }[]>`
      SELECT t.id, t.code, t.is_scanned, t.holder_name,
             s.section_key AS seat_section, s.row_no AS seat_row, s.seat_no AS seat_number
      FROM tickets t LEFT JOIN event_seats s ON s.id = t.seat_id
      WHERE t.order_id = ${id} ORDER BY t.id
    `;
    return ok({ ...order, tickets });
  },

  // Verifikasi manual (cadangan Midtrans, PRD §4.6) oleh admin atau EO pemilik event (keputusan §11 F).
  async verifyOrder(actor: Actor, id: number, approve: boolean) {
    const access = await this.orderFor(actor, id);
    if (!access.ok) return access;
    // lock baris order supaya approve/reject tidak balapan dengan approve lain, webhook, atau expiry
    const result = await sql.begin(async (tx): Promise<Result<OrderRow>> => {
      await expireOrder(tx, id);
      const [order] = await tx<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} FOR UPDATE`;
      if (!order) return fail(404, "order not found");
      if (order.status === "expired") return fail(409, "order has expired", "ORDER_EXPIRED");
      if (order.status !== "pending_payment") return fail(400, "order is not pending payment");

      if (approve) {
        // kategori seat: hold kursi harus masih berlaku (sama dengan bayar oleh customer)
        const seats = await seatHoldValid(tx, id);
        if (!seats.ok) return seats;
        await markOrderPaid(tx, order, { method: "manual" });
      } else {
        await tx`UPDATE orders SET status = 'rejected' WHERE id = ${id}`;
        await releaseOrderSeats(tx, id);
      }
      if (actor.role === "admin") await tx`UPDATE orders SET verified_by = ${actor.id}, verified_by_organizer = NULL WHERE id = ${id}`;
      else await tx`UPDATE orders SET verified_by = NULL, verified_by_organizer = ${actor.id} WHERE id = ${id}`;
      return ok(order);
    });
    if (!result.ok) return result;
    return ok({ message: approve ? "order approved" : "order rejected" });
  },

  async refundOrder(actor: Actor, id: number) {
    const access = await this.orderFor(actor, id);
    if (!access.ok) return access;
    const result = await sql.begin(async (tx): Promise<Result<{ message: string }>> => {
      const [order] = await tx<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} FOR UPDATE`;
      if (!order) return fail(404, "order not found");
      if (order.status !== "paid") return fail(400, "only paid orders can be refunded");
      const [event] = await tx<{ date: Date }[]>`SELECT date FROM events WHERE id = ${order.event_id}`;
      if (new Date() > new Date(event.date)) return fail(400, "event already ended, no refunds");
      await tx`UPDATE orders SET status = 'refunded' WHERE id = ${id}`;
      await tx`UPDATE ticket_categories SET sold = GREATEST(sold - ${order.quantity}, 0) WHERE id = ${order.ticket_category_id}`;
      // tiket dihapus; manifest staff berikutnya tidak memuatnya lagi (scan -> TIDAK VALID); kursi kembali tersedia
      await tx`DELETE FROM tickets WHERE order_id = ${id}`;
      await unsellOrderSeats(tx, id);
      return ok({ message: "order refunded" });
    });
    // email setelah commit; gagal kirim tidak memengaruhi refund (dicatat di email_logs)
    if (result.ok) queueOrderEmail(id, { template: "refund_processed" });
    return result;
  },

  // Pembayaran yang perlu refund (payment_refunds.id): admin / EO pemilik event menandai sudah dikembalikan.
  // internal_note hanya untuk admin/EO; customer_message (opsional) tampil di halaman order customer.
  async refundHandled(actor: Actor, refundId: number, input: { internal_note: string; customer_message: string }) {
    if (!Number.isSafeInteger(refundId)) return fail(404, "refund not found");
    const [refund] = await sql<{ order_id: number }[]>`SELECT order_id FROM payment_refunds WHERE id = ${refundId}`;
    if (!refund) return fail(404, "refund not found");
    const access = await this.orderFor(actor, refund.order_id);
    if (!access.ok) return access;
    const [row] = await sql<{ id: number }[]>`
      UPDATE payment_refunds SET handled_at = now(), internal_note = ${input.internal_note},
        customer_message = ${input.customer_message},
        handled_by = ${actor.role === "admin" ? actor.id : null},
        handled_by_organizer = ${actor.role === "admin" ? null : actor.id}
      WHERE id = ${refundId} AND handled_at IS NULL
      RETURNING id
    `;
    if (!row) return fail(409, "refund was already handled", "REFUND_NOT_REQUIRED");
    queueOrderEmail(refund.order_id, { template: "refund_processed", refundId });
    return ok({ message: "refund marked as handled" });
  },

  // Scan web (ruang kerja Validasi: Kamera / Input kode). eventId = event yang sedang divalidasi.
  async scanValidate(actor: Actor, input: { qr_code?: string; code?: string; event_id?: number }) {
    // QR: tanda tangan Ed25519 dicek dulu; kode manual langsung dicari di DB
    if (input.qr_code) {
      const check = verifyQr(input.qr_code);
      if (!check.ok) return fail(400, "invalid QR code", "INVALID_QR", { reason: check.reason });
    }
    if (input.event_id !== undefined) {
      const access = await eventFor(actor, input.event_id);
      if (!access.ok) return access;
    }

    const [ticket] = await sql<(ScannedTicket & { is_scanned: boolean; ended: boolean; organizer_id: number; scanned_at: Date | null })[]>`
      SELECT t.id, t.code, t.order_id, t.is_scanned, t.scanned_at, e.id AS event_id, e.organizer_id, e.title, e.date, e.venue,
             tc.name AS category_name, c.name AS owner_name, (e.date + interval '1 day' < now()) AS ended,
             t.holder_name, s.section_key AS seat_section, s.row_no AS seat_row, s.seat_no AS seat_number
      FROM tickets t
      LEFT JOIN event_seats s ON s.id = t.seat_id
      JOIN orders o ON o.id = t.order_id
      JOIN events e ON e.id = o.event_id
      JOIN customers c ON c.id = t.owner_id
      LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
      WHERE ${input.qr_code ? sql`t.qr_code = ${input.qr_code}` : sql`t.code = ${input.code ?? ""}`}
    `;
    if (!ticket) return fail(404, "ticket not found", "TICKET_NOT_FOUND");
    if (!owns(actor, ticket.organizer_id)) return notOwner();
    if (input.event_id !== undefined && ticket.event_id !== input.event_id)
      return fail(409, "ticket belongs to another event", "WRONG_EVENT", { event_title: ticket.title });
    if (ticket.is_scanned)
      return fail(409, "ticket already scanned", "ALREADY_SCANNED", { scanned_at: ticket.scanned_at });
    if (ticket.ended) return fail(400, "event already ended", "EVENT_ENDED");

    // atomik: dua scan bersamaan hanya satu yang lolos (yang lain dapat 0 baris)
    const [scanned] = await sql<{ id: number }[]>`
      UPDATE tickets SET is_scanned = true, scanned_at = now(), scanned_device = 'web',
        scanned_by_admin = ${actor.role === "admin" ? actor.id : null},
        scanned_by_organizer = ${actor.role === "organizer" ? actor.id : null}
      WHERE id = ${ticket.id} AND is_scanned = false RETURNING id
    `;
    if (!scanned) return fail(409, "ticket already scanned", "ALREADY_SCANNED");
    const { is_scanned: _s, ended: _e, organizer_id: _o, scanned_at: _a, ...view } = ticket;
    return ok({ message: "ticket valid", ticket: view });
  },
};

// sort_order rapat 0..n-1 setelah hapus gambar
async function compactImages(tx: Tx, eventId: number) {
  await tx`SET CONSTRAINTS event_images_event_order_key DEFERRED`;
  await tx`
    UPDATE event_images ei SET sort_order = x.rn - 1
    FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY sort_order, id) AS rn FROM event_images WHERE event_id = ${eventId}) x
    WHERE ei.id = x.id
  `;
}
