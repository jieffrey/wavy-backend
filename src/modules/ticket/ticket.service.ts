import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { maskNik } from "../../utils/buyer-data";
import { expireByCustomer } from "../../utils/order-expiry";

// QR tiket = token Ed25519 (utils/ticket-signing.ts); app staff memverifikasinya offline
// dengan public key dari GET /tickets/public-key.

/** satu baris Aktivitas Tiket. purchase: status = status pesanan; transfer_*: counterparty = email penerima
 * (keluar) atau nama pengirim (masuk), ticket_id = tiket yang dipindah. */
export type TicketActivity = {
  id: string;
  type: "purchase" | "transfer_out" | "transfer_in";
  status: string | null;
  order_id: number;
  ticket_id: number | null;
  quantity: number;
  event_title: string | null;
  category_name: string | null;
  poster_url: string | null;
  counterparty: string | null;
  occurred_at: Date;
};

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
    // pindah pemilik + catat riwayat (Aktivitas Tiket) dalam satu transaksi; owner_id dicek ulang supaya
    // transfer ganda bersamaan tidak tercatat dua kali
    const moved = await sql.begin(async (tx) => {
      const [row] = await tx<{ id: number }[]>`
        UPDATE tickets SET owner_id = ${target.id}, holder_name = ${target.holder}, holder_id_number = ''
        WHERE id = ${id} AND owner_id = ${customerId}
        RETURNING id
      `;
      if (!row) return false;
      await tx`INSERT INTO ticket_transfers (ticket_id, from_customer_id, to_customer_id) VALUES (${id}, ${customerId}, ${target.id})`;
      return true;
    });
    if (!moved) return fail(404, "ticket not found");
    return ok({ message: "ticket transferred" });
  },

  // Aktivitas Tiket (mobile): pembelian (status pesanan terkini) + transfer keluar/masuk, terbaru dulu.
  // Data asli dari orders & ticket_transfers; teks dirakit klien (dua bahasa).
  async activities(customerId: number): Promise<Result<TicketActivity[]>> {
    await expireByCustomer(sql, customerId);
    const rows = await sql<TicketActivity[]>`
      SELECT * FROM (
        SELECT 'order-' || o.id AS id, 'purchase' AS type, o.status, o.id AS order_id, NULL::bigint AS ticket_id,
               o.quantity, e.title AS event_title, tc.name AS category_name, e.poster_url, NULL::text AS counterparty,
               COALESCE(o.paid_at, o.created_at) AS occurred_at
        FROM orders o
        LEFT JOIN events e ON e.id = o.event_id
        LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
        WHERE o.customer_id = ${customerId}
        UNION ALL
        SELECT 'transfer-' || tt.id || CASE WHEN tt.from_customer_id = ${customerId} THEN '-out' ELSE '-in' END,
               CASE WHEN tt.from_customer_id = ${customerId} THEN 'transfer_out' ELSE 'transfer_in' END,
               NULL, o.id, t.id, 1, e.title, tc.name, e.poster_url,
               CASE WHEN tt.from_customer_id = ${customerId}
                    THEN rc.email
                    ELSE COALESCE(NULLIF(btrim(sc.name), ''), sc.email) END,
               tt.created_at
        FROM ticket_transfers tt
        JOIN tickets t ON t.id = tt.ticket_id
        JOIN orders o ON o.id = t.order_id
        LEFT JOIN events e ON e.id = o.event_id
        LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
        JOIN customers sc ON sc.id = tt.from_customer_id
        JOIN customers rc ON rc.id = tt.to_customer_id
        WHERE tt.from_customer_id = ${customerId} OR tt.to_customer_id = ${customerId}
      ) a
      ORDER BY occurred_at DESC
      LIMIT 200
    `;
    return ok(rows);
  },
};
