import { sql } from "../../db/client";
import { ok } from "../../types/result";
import { categoryStatesSql } from "../../utils/quota";
import { eventStatusOf, type CategoryState, type SalesWindow } from "../../utils/sales-status";

type FeaturedRow = SalesWindow & {
  id: number;
  title: string;
  category: string;
  event_type: string;
  venue: string;
  date: Date;
  poster_url: string;
  banner_url: string;
  poster_vertical: boolean;
  artist_name: string;
  organizer_name: string;
  cats: CategoryState[];
  now: Date;
};

export const homepageService = {
  async get() {
    // remaining_ticket memakai rumus kuota yang sama dengan /concerts & POST /orders,
    // supaya angka dan sales_status tidak saling bertentangan
    // carousel home: konser berposter vertikal asli (banner yang dibingkai blur tampak buruk di kartu poster); bila
    // belum ada konser berposter asli, event lain berposter asli; belum ada satu pun = 6 event terdekat seperti biasa
    const rows = await sql<FeaturedRow[]>`
      SELECT e.id, e.title, e.category, e.event_type, e.venue, e.date, e.poster_url, e.banner_url, e.poster_vertical,
        e.status, e.sales_start_at, e.sales_end_at, now() AS now,
        a.name AS artist_name, o.name AS organizer_name,
        ${categoryStatesSql(sql)} AS cats
      FROM events e
      JOIN artists a ON a.id = e.artist_id
      JOIN organizers o ON o.id = e.organizer_id AND o.status = 'active'
      WHERE e.status = 'published' AND e.date >= now()
      ORDER BY e.poster_vertical DESC, (e.event_type = 'konser') DESC, e.date ASC
      LIMIT 6
    `;
    const vertical = rows.filter((r) => r.poster_vertical);
    const concerts = vertical.filter((r) => r.event_type === "konser");
    const featured = concerts.length ? concerts : vertical.length ? vertical : rows;
    const featured_events = featured.map(({ now, status, sales_start_at, sales_end_at, cats, poster_vertical: _v, ...e }) => {
      const { sales_status, remaining } = eventStatusOf({ status, sales_start_at, sales_end_at }, cats, now);
      return { ...e, remaining_ticket: remaining, sales_status };
    });
    const popular_artists = await sql`
      SELECT a.id, a.name, a.genre, a.photo_url, COUNT(fa.id)::int AS follower_count
      FROM artists a
      LEFT JOIN favorite_artists fa ON fa.artist_id = a.id
      GROUP BY a.id
      ORDER BY follower_count DESC, a.id ASC
      LIMIT 8
    `;
    return ok({ featured_events, popular_artists });
  },
};