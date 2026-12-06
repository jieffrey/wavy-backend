import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { rateLimit } from "../../utils/rate-limit";
import { signStaff, type StaffActor } from "../../middleware/auth.middleware";
import { publicKeys } from "../../utils/ticket-signing";
import { syncScans, type SyncScan } from "./scan-sync";

// API app mobile mode staff (PLAN-v3 §3.4). Staff hanya melihat event yang DITUGASKAN.

export type ManifestTicket = {
  id: number;
  code: string;
  category: string;
  owner_name: string;
  status: "valid" | "scanned";
  scanned_at: Date | null;
  /** kategori seat: Section / Baris / Kursi */
  seat_section: string | null;
  seat_row: number | null;
  seat_number: number | null;
};

const assignedEventsSql = (staffId: number) => sql<
  { id: number; title: string; date: Date; venue: string; poster_url: string; banner_url: string; organizer_name: string; ends_at: Date; tickets: number; checked_in: number }[]
>`
  SELECT e.id, e.title, e.date, e.venue, e.poster_url, e.banner_url, o.name AS organizer_name,
    e.date + interval '1 day' AS ends_at,
    (SELECT COUNT(*) FROM tickets t JOIN orders ord ON ord.id = t.order_id WHERE ord.event_id = e.id)::int AS tickets,
    (SELECT COUNT(*) FROM tickets t JOIN orders ord ON ord.id = t.order_id WHERE ord.event_id = e.id AND t.is_scanned)::int AS checked_in
  FROM event_staff es
  JOIN events e ON e.id = es.event_id
  JOIN organizers o ON o.id = e.organizer_id
  WHERE es.staff_id = ${staffId} AND es.revoked_at IS NULL AND e.status <> 'draft'
  ORDER BY e.date ASC
`;

async function assignedEvent(staff: StaffActor, eventId: number) {
  if (!Number.isInteger(eventId)) return fail(404, "event not found");
  const [e] = await sql<{ id: number; title: string; date: Date; venue: string; ends_at: Date }[]>`
    SELECT e.id, e.title, e.date, e.venue, e.date + interval '1 day' AS ends_at
    FROM event_staff es JOIN events e ON e.id = es.event_id
    WHERE es.staff_id = ${staff.id} AND es.event_id = ${eventId} AND es.revoked_at IS NULL
  `;
  if (!e) return fail(403, "you are not assigned to this event", "NOT_ASSIGNED");
  return ok(e);
}

const profile = (s: { id: number; name: string; email: string; organizer_id: number; organizer_name: string; is_active: boolean }) => ({
  id: s.id,
  name: s.name,
  email: s.email,
  is_active: s.is_active,
  organizer: { id: s.organizer_id, name: s.organizer_name },
});

export const staffService = {
  // Staff aktif: token penuh 12 jam. Staff nonaktif: token khusus sinkron 1 jam + inactive: true,
  // supaya scan sebelum penonaktifan masih bisa dikirim (PLAN-v3 §7.3).
  async login(email: string, password: string) {
    const key = `staff-login:${email.toLowerCase()}`;
    const [s] = await sql<
      { id: number; name: string; email: string; password: string; is_active: boolean; deactivated_at: Date | null; organizer_id: number; organizer_name: string }[]
    >`
      SELECT s.id, s.name, s.email, s.password, s.is_active, s.deactivated_at, s.organizer_id, o.name AS organizer_name
      FROM staff s JOIN organizers o ON o.id = s.organizer_id
      WHERE s.email = ${email.trim().toLowerCase()}
    `;
    if (!s || !(await bcrypt.compare(password, s.password))) {
      return rateLimit(key, 5, 15 * 60 * 1000)
        ? fail(401, "invalid email or password", "INVALID_CREDENTIALS")
        : fail(429, "too many login attempts, try again later", "RATE_LIMITED");
    }
    const scope = s.is_active ? "full" : "sync";
    return ok({
      access_token: signStaff(s.id, scope),
      scope,
      inactive: !s.is_active,
      deactivated_at: s.deactivated_at,
      staff: profile(s),
    });
  },

  async me(staff: StaffActor) {
    const [s] = await sql<{ id: number; name: string; email: string; organizer_id: number; organizer_name: string; is_active: boolean }[]>`
      SELECT s.id, s.name, s.email, s.organizer_id, o.name AS organizer_name, s.is_active
      FROM staff s JOIN organizers o ON o.id = s.organizer_id WHERE s.id = ${staff.id}
    `;
    return ok(profile(s));
  },

  async updateName(staff: StaffActor, name: string) {
    await sql`UPDATE staff SET name = ${name}, updated_at = now() WHERE id = ${staff.id}`;
    return this.me(staff);
  },

  async changePassword(staff: StaffActor, current: string, next: string): Promise<Result<{ message: string }>> {
    if (!rateLimit(`staff-pw:${staff.id}`, 5, 15 * 60 * 1000)) return fail(429, "too many attempts, try again later", "RATE_LIMITED");
    const [row] = await sql<{ password: string }[]>`SELECT password FROM staff WHERE id = ${staff.id}`;
    if (!(await bcrypt.compare(current, row.password))) return fail(400, "current password is wrong", "WRONG_PASSWORD");
    await sql`UPDATE staff SET password = ${bcrypt.hashSync(next, 10)}, updated_at = now() WHERE id = ${staff.id}`;
    return ok({ message: "password changed" });
  },

  async events(staff: StaffActor) {
    return ok(await assignedEventsSql(staff.id));
  },

  // Manifest data minimum (PLAN-v3 §7.3 #2): tanpa email, telepon, NIK, tanggal lahir.
  // Selalu penuh (bukan delta): tiket refund sudah dihapus, jadi tiket yang hilang dari manifest = tidak berlaku.
  async manifest(staff: StaffActor, eventId: number) {
    const access = await assignedEvent(staff, eventId);
    if (!access.ok) return access;
    const tickets = await sql<ManifestTicket[]>`
      SELECT t.id, t.code, tc.name AS category, COALESCE(NULLIF(t.holder_name, ''), NULLIF(c.name, ''), 'Pemilik tiket') AS owner_name,
        CASE WHEN t.is_scanned THEN 'scanned' ELSE 'valid' END AS status, t.scanned_at,
        s.section_key AS seat_section, s.row_no AS seat_row, s.seat_no AS seat_number
      FROM tickets t
      LEFT JOIN event_seats s ON s.id = t.seat_id
      JOIN orders o ON o.id = t.order_id
      JOIN ticket_categories tc ON tc.id = o.ticket_category_id
      JOIN customers c ON c.id = t.owner_id
      WHERE o.event_id = ${eventId} AND o.status = 'paid'
      ORDER BY t.id
    `;
    const version = createHash("sha1")
      .update(tickets.map((t) => `${t.id}:${t.code}:${t.status}`).join("|"))
      .digest("hex")
      .slice(0, 16);
    return ok({
      event: access.data,
      version,
      server_time: new Date(),
      keys: publicKeys(),
      tickets,
    });
  },

  async stats(staff: StaffActor, eventId: number) {
    const access = await assignedEvent(staff, eventId);
    if (!access.ok) return access;
    const [row] = await sql<{ tickets: number; checked_in: number; mine: number }[]>`
      SELECT COUNT(*)::int AS tickets, COUNT(*) FILTER (WHERE t.is_scanned)::int AS checked_in,
        COUNT(*) FILTER (WHERE t.scanned_by_staff = ${staff.id})::int AS mine
      FROM tickets t JOIN orders o ON o.id = t.order_id WHERE o.event_id = ${eventId}
    `;
    const per_category = await sql`
      SELECT tc.name, COUNT(t.id)::int AS tickets, COUNT(t.id) FILTER (WHERE t.is_scanned)::int AS checked_in
      FROM ticket_categories tc
      LEFT JOIN orders o ON o.ticket_category_id = tc.id AND o.status = 'paid'
      LEFT JOIN tickets t ON t.order_id = o.id
      WHERE tc.event_id = ${eventId} GROUP BY tc.id ORDER BY tc.id
    `;
    return ok({ ...row, not_checked_in: row.tickets - row.checked_in, per_category });
  },

  async sync(staff: StaffActor, deviceId: string, scans: SyncScan[]) {
    const results = await syncScans({ id: staff.id, organizerId: staff.organizerId, deactivatedAt: staff.deactivatedAt }, deviceId, scans);
    return ok({ server_time: new Date(), inactive: !staff.isActive, results });
  },
};
