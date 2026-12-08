import type { PendingQuery, Row } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { categoryStatesSql } from "../../utils/quota";
import { eventStatusOf, type CategoryState, type SalesStatus } from "../../utils/sales-status";

// Profil publik Event Creator: /organizers/:key (key = slug atau id angka). Hanya EO aktif.
// Data profil sama dengan Pengaturan Akun EO (tabel organizers) — tidak ada salinan terpisah.

export type EventTab = "active" | "past";
export type EventSort = "start_asc" | "start_desc" | "name_asc" | "name_desc";
export const EVENT_SORTS: EventSort[] = ["start_asc", "start_desc", "name_asc", "name_desc"];

type OrgRow = {
  id: number;
  slug: string | null;
  name: string;
  avatar_url: string;
  banner_url: string;
  address: string;
  about: string;
  twitter: string;
  instagram: string;
  facebook_url: string;
  created_at: Date;
  featured_event_id: number | null;
};

export type OrganizerEvent = {
  id: number;
  title: string;
  date: Date;
  venue: string;
  poster_url: string;
  banner_url: string;
  min_price: string | null;
  sales_status: SalesStatus;
};

async function findOrganizer(key: string): Promise<OrgRow | undefined> {
  const byId = /^[0-9]{1,15}$/.test(key);
  const [o] = await sql<OrgRow[]>`
    SELECT id::int AS id, slug, name, avatar_url, banner_url, address, about, twitter, instagram, facebook_url, created_at,
           featured_event_id::int AS featured_event_id
    FROM organizers
    WHERE status = 'active' AND ${byId ? sql`id = ${Number(key)}` : sql`slug = ${key.toLowerCase()}`}
  `;
  return o;
}

// aktif = tanggal event belum lewat; lalu = sudah lewat. Draft tidak pernah tampil.
const tabSql = (tab: EventTab) => (tab === "active" ? sql`e.date >= now()` : sql`e.date < now()`);
const orderSql = (sort: EventSort) =>
  ({
    start_asc: sql`e.date ASC, e.id ASC`,
    start_desc: sql`e.date DESC, e.id DESC`,
    name_asc: sql`lower(e.title) ASC, e.id ASC`,
    name_desc: sql`lower(e.title) DESC, e.id DESC`,
  })[sort];

type Fragment = PendingQuery<Row[]>;

async function eventsWhere(where: Fragment, order: Fragment, limit: number, offset: number): Promise<OrganizerEvent[]> {
  const rows = await sql<(Omit<OrganizerEvent, "sales_status"> & { sales_start_at: Date | null; sales_end_at: Date | null; status: string; now: Date; cats: CategoryState[] })[]>`
    SELECT e.id::int AS id, e.title, e.date, e.venue, e.poster_url, e.banner_url, e.status, e.sales_start_at, e.sales_end_at, now() AS now,
           (SELECT MIN(tc.price) FROM ticket_categories tc WHERE tc.event_id = e.id AND tc.is_active) AS min_price,
           ${categoryStatesSql(sql)} AS cats
    FROM events e
    WHERE e.status IN ('published', 'closed') AND ${where}
    ORDER BY ${order}
    LIMIT ${limit} OFFSET ${offset}
  `;
  return rows.map(({ now, cats, sales_start_at, sales_end_at, status, ...r }) => ({
    ...r,
    sales_status: eventStatusOf({ status, sales_start_at, sales_end_at }, cats, now).sales_status,
  }));
}

export const organizerService = {
  async profile(key: string): Promise<
    Result<
      Omit<OrgRow, "featured_event_id"> & {
        featured_event: OrganizerEvent | null;
        counts: { active: number; past: number };
      }
    >
  > {
    const o = await findOrganizer(key);
    if (!o) return fail(404, "organizer not found");
    const [c] = await sql<{ active: number; past: number }[]>`
      SELECT COUNT(*) FILTER (WHERE e.date >= now())::int AS active, COUNT(*) FILTER (WHERE e.date < now())::int AS past
      FROM events e WHERE e.organizer_id = ${o.id} AND e.status IN ('published', 'closed')
    `;
    const featured = o.featured_event_id
      ? (await eventsWhere(sql`e.organizer_id = ${o.id} AND e.id = ${o.featured_event_id}`, sql`e.id`, 1, 0))[0] ?? null
      : null;
    const { featured_event_id: _f, ...rest } = o;
    return ok({ ...rest, featured_event: featured, counts: c });
  },

  async events(
    key: string,
    q: { tab: EventTab; sort: EventSort; page: number; limit: number }
  ): Promise<Result<{ items: OrganizerEvent[]; total: number; page: number; limit: number }>> {
    const o = await findOrganizer(key);
    if (!o) return fail(404, "organizer not found");
    const where = sql`e.organizer_id = ${o.id} AND ${tabSql(q.tab)}`;
    const [{ total }] = await sql<{ total: number }[]>`
      SELECT COUNT(*)::int AS total FROM events e WHERE e.status IN ('published', 'closed') AND ${where}
    `;
    const items = await eventsWhere(where, orderSql(q.sort), q.limit, (q.page - 1) * q.limit);
    return ok({ items, total, page: q.page, limit: q.limit });
  },
};
