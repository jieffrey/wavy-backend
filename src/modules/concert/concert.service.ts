import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { categoryStatesSql, remainingQuotaSql } from "../../utils/quota";
import { parseTerms, termsToHtml, type TermsGroup } from "../../utils/terms";
import {
  categoryStatus,
  eventStatusFromCategories,
  eventStatusOf,
  type CategorySalesStatus,
  type CategoryState,
  type SalesStatus,
} from "../../utils/sales-status";

type ConcertRow = {
  id: number;
  title: string;
  category: string;
  /** tipe event (migration 020), filter "Semua Tipe" */
  event_type: string;
  venue: string;
  date: Date;
  poster_url: string;
  banner_url: string;
  status: string;
  artist_name: string;
  organizer_id: number;
  organizer_name: string;
  organizer_slug: string | null;
  organizer_avatar: string;
  min_price: string | null;
  remaining: number;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
};
type ConcertDetailRow = {
  id: number;
  organizer_id: number;
  organizer_name: string;
  organizer_slug: string | null;
  organizer_avatar: string;
  artist_id: number;
  title: string;
  category: string;
  event_type: string;
  venue: string;
  date: Date;
  poster_url: string;
  banner_url: string;
  description: string;
  terms: unknown;
  seatmap: string;
  status: string;
  artist_name: string;
  genre: string;
  photo_url: string;
  bio: string;
  countdown_seconds: number;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
  now: Date;
};
type CategoryRow = {
  id: number;
  event_id: number;
  name: string;
  price: string;
  quota: number;
  sold: number;
  remaining: number;
  benefits: string;
  is_active: boolean;
  sales_start_at: Date | null;
  sales_end_at: Date | null;
  /** section = pilih section, seat = pilih kursi bernomor di peta venue */
  selection_mode: "section" | "seat";
};

type ReviewRow = {
  id: number;
  rating: number;
  comment: string | null;
  created_at: Date;
  customer_name: string;
};

export const concertService = {
  async list(category?: string, q?: string): Promise<Result<(ConcertRow & { sales_status: SalesStatus })[]>> {
    // kategori nonaktif tidak dihitung (harga & sisa); event EO yang tidak aktif (suspend) disembunyikan (keputusan §11 D)
    const rows = await sql<(Omit<ConcertRow, "remaining"> & { now: Date; cats: CategoryState[] })[]>`
        SELECT e.id, e.title, e.category, e.event_type, e.venue, e.date, e.poster_url, e.banner_url, e.status,
               e.sales_start_at, e.sales_end_at, now() AS now,
               a.name AS artist_name, o.id AS organizer_id, o.name AS organizer_name,
               o.slug AS organizer_slug, o.avatar_url AS organizer_avatar,
               (SELECT MIN(tc.price) FROM ticket_categories tc WHERE tc.event_id = e.id AND tc.is_active) AS min_price,
               ${categoryStatesSql(sql)} AS cats
        FROM events e
        JOIN artists a ON a.id = e.artist_id
        JOIN organizers o ON o.id = e.organizer_id AND o.status = 'active'
        WHERE e.status IN ('published', 'closed') -- draft tersembunyi; closed tampil dengan sales_status
          ${category ? sql`AND e.category = ${category}` : sql``}
          ${q ? sql`AND (e.title ILIKE ${`%${q}%`} OR a.name ILIKE ${`%${q}%`})` : sql``}
        ORDER BY e.date ASC
      `;
    return ok(
      rows.map(({ now, cats, ...row }) => {
        const { sales_status, remaining } = eventStatusOf(row, cats, now);
        return { ...row, remaining, sales_status };
      })
    );
  },

  async detail(
    id: number,
  ): Promise<
    Result<
      Omit<ConcertDetailRow, "terms" | "seatmap" | "now"> & {
        gallery: string[];
        terms: TermsGroup[];
        terms_conditions: string;
        seatmap: { name: string; images: string[] } | null;
        sales_status: SalesStatus;
        organizer: { id: number; name: string };
        lineup: { id: number; name: string; genre: string; photo_url: string }[];
        ticket_categories: (CategoryRow & { sales_status: CategorySalesStatus })[];
        reviews: ReviewRow[];
        avg_rating: number;
        review_count: number;
      }
    >
  > {
    const [event] = await sql<ConcertDetailRow[]>`
      SELECT e.*, a.name AS artist_name, a.genre, a.photo_url, a.bio, o.name AS organizer_name,
        GREATEST(EXTRACT(EPOCH FROM (e.date - now()))::int, 0) AS countdown_seconds, now() AS now
      FROM events e
      JOIN artists a ON a.id = e.artist_id
      JOIN organizers o ON o.id = e.organizer_id AND o.status = 'active'
      WHERE e.id = ${id} AND e.status IN ('published', 'closed')
    `;
    // closed tetap tampil (sales_status = closed) supaya link lama tidak 404; draft tetap tersembunyi
    if (!event) return fail(404, "concert not found");
    const gallery = (
      await sql<{ url: string }[]>`SELECT url FROM event_images WHERE event_id = ${id} ORDER BY sort_order, id`
    ).map((g) => g.url);
    const terms = parseTerms(event.terms);
    let seatmap: { name: string; images: string[] } | null = null;
    try {
      const parsed = JSON.parse(event.seatmap || "null") as
        | { name: string; image?: string; images?: string[] }
        | null;
      if (parsed) {
        seatmap = { name: parsed.name, images: parsed.images?.length ? parsed.images : parsed.image ? [parsed.image] : [] };
      }
    } catch {
      seatmap = null;
    }
    // kategori nonaktif disembunyikan dari pelanggan
    const categories = await sql<CategoryRow[]>`
      SELECT tc.*, ${remainingQuotaSql(sql)} AS remaining
      FROM ticket_categories tc
      WHERE tc.event_id = ${id} AND tc.is_active
      ORDER BY tc.id
    `;
    const { now, terms: _rawTerms, ...eventFields } = event;
    const ticket_categories = categories.map((c) => ({
      ...c,
      sales_status: categoryStatus(event, c, c.remaining, now),
    }));
    const sales_status = eventStatusFromCategories(
      event,
      ticket_categories.map((c) => c.sales_status),
      now
    );
    const lineup = await sql<{ id: number; name: string; genre: string; photo_url: string }[]>`
      SELECT a.id, a.name, a.genre, a.photo_url FROM event_lineup l JOIN artists a ON a.id = l.artist_id
      WHERE l.event_id = ${id} ORDER BY l.sort_order, l.id
    `;
    const [rating] = await sql<{ avg_rating: number; review_count: number }[]>`
      SELECT COALESCE(AVG(rating), 0)::float8 AS avg_rating, COUNT(*)::int AS review_count
      FROM reviews
      WHERE event_id = ${id}
    `;
    const reviews = await sql<ReviewRow[]>`
      SELECT r.id, r.rating, r.comment, r.created_at, c.name AS customer_name
      FROM reviews r
      JOIN customers c ON c.id = r.customer_id
      WHERE r.event_id = ${id}
      ORDER BY r.created_at DESC
    `;
    return ok({
      ...eventFields,
      gallery,
      terms,
      terms_conditions: termsToHtml(terms),
      seatmap,
      sales_status,
      organizer: { id: event.organizer_id, name: event.organizer_name },
      lineup,
      ticket_categories,
      reviews,
      avg_rating: rating.avg_rating,
      review_count: rating.review_count,
    });
  },

  async notifyMe(
    customerId: number,
    eventId: number,
  ): Promise<Result<{ message: string }>> {
    // boleh subscribe ke event apapun yang ada (belum dibuka = draft), notif dikirim saat publish
    const [event] = await sql<
      { id: number }[]
    >`SELECT id FROM events WHERE id = ${eventId}`;
    if (!event) return fail(404, "concert not found");
    await sql`
      INSERT INTO notify_requests (customer_id, event_id)
      VALUES (${customerId}, ${eventId}) ON CONFLICT DO NOTHING
    `;
    return ok({ message: "notification requested" });
  },

  async cancelNotifyMe(customerId: number, eventId: number) {
    await sql`DELETE FROM notify_requests WHERE customer_id = ${customerId} AND event_id = ${eventId}`;
    return ok({ message: "notification cancelled" });
  },
};
