import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { maskNik } from "../../utils/buyer-data";

// QR tiket = token Ed25519 (utils/ticket-signing.ts); app staff memverifikasinya offline
// dengan public key dari GET /tickets/public-key.

type TicketRow = {
  id: number;
  order_id: number;
  owner_id: number;
  code: string;
  qr_code: string;
  is_scanned: boolean;
  holder_name: string;
  holder_id_number: string; // ter-mask
  event_id: number;
  title: string;
  date: Date;
  venue: string;
  category: string;
  poster_url: string;
  /** kategori seat: Section / Baris / Kursi (null untuk kategori per section) */
  seat_section: string | null;
  seat_row: number | null;
  seat_number: number | null;
};

const walletSelect = sql`
  SELECT t.id, t.order_id, t.owner_id, t.code, t.qr_code, t.is_scanned, t.holder_name, t.holder_id_number,
         e.id AS event_id, e.title, e.date, e.venue, e.category, e.poster_url,
         s.section_key AS seat_section, s.row_no AS seat_row, s.seat_no AS seat_number
  FROM tickets t
  LEFT JOIN event_seats s ON s.id = t.seat_id
  JOIN orders o ON o.id = t.order_id
  JOIN events e ON e.id = o.event_id
`;

const masked = (t: TicketRow): TicketRow => ({ ...t, holder_id_number: maskNik(t.holder_id_number) });

export const ticketService = {
  async list(customerId: number) {
    const rows = await sql<TicketRow[]>`
      ${walletSelect}
      WHERE t.owner_id = ${customerId}
      ORDER BY e.date ASC, t.id ASC
    `;
    return ok(rows.map(masked));
  },

  async get(customerId: number, id: number): Promise<Result<TicketRow>> {
    const [ticket] = await sql<TicketRow[]>`
      ${walletSelect}
      WHERE t.id = ${id} AND t.owner_id = ${customerId}
    `;
    if (!ticket) return fail(404, "ticket not found");
    return ok(masked(ticket));
  },

  async transfer(customerId: number, id: number, toEmail: string): Promise<Result<{ message: string }>> {
    const [ticket] = await sql<{ id: number; is_scanned: boolean }[]>`
      SELECT t.id, t.is_scanned FROM tickets t
      WHERE t.id = ${id} AND t.owner_id = ${customerId}
    `;
    if (!ticket) return fail(404, "ticket not found");
    if (ticket.is_scanned) return fail(400, "ticket already scanned, cannot transfer");
    const [target] = await sql<{ id: number; holder: string }[]>`
      SELECT id, left(COALESCE(NULLIF(btrim(name), ''), email), 100) AS holder FROM customers WHERE email = ${toEmail}
    `;
    if (!target) return fail(404, "customer not found");
    if (target.id === customerId) return fail(400, "cannot transfer to yourself");
    const [event] = await sql<{ date: Date }[]>`
      SELECT e.date FROM tickets t JOIN orders o ON o.id = t.order_id JOIN events e ON e.id = o.event_id
      WHERE t.id = ${id}
    `;
    if (new Date() > new Date(event.date)) return fail(400, "event already ended");
    // pemegang baru = penerima; NIK pemegang lama tidak ikut pindah
    await sql`UPDATE tickets SET owner_id = ${target.id}, holder_name = ${target.holder}, holder_id_number = '' WHERE id = ${id}`;
    return ok({ message: "ticket transferred" });
  },
};