import bcrypt from "bcryptjs";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { BackstageActor } from "../../middleware/auth.middleware";
import { officialOrganizerId } from "../../utils/official";

// Menu Staff di Backstage (PLAN-v3 §3.2): EO membuat staff untuk dirinya; admin untuk EO mana pun.
// Penugasan per event; FK komposit event_staff menjamin staff hanya bertugas di event EO-nya sendiri.

type Actor = BackstageActor;

export type StaffRow = {
  id: number;
  organizer_id: number;
  organizer_name: string;
  name: string;
  email: string;
  is_active: boolean;
  deactivated_at: Date | null;
  created_at: Date;
  created_by_admin: number | null;
  events: { id: number; title: string; date: Date }[];
  scan_count: number;
};

const owns = (actor: Actor, organizerId: number) => actor.role === "admin" || actor.organizerId === organizerId;
const notOwner = () => fail(403, "this resource belongs to another organizer", "NOT_OWNER");

const selectStaff = (f: { id?: number; organizerId?: number }) => sql<StaffRow[]>`
  SELECT s.id, s.organizer_id, o.name AS organizer_name, s.name, s.email, s.is_active, s.deactivated_at, s.created_at,
    s.created_by_admin,
    COALESCE((
      SELECT json_agg(json_build_object('id', e.id, 'title', e.title, 'date', e.date) ORDER BY e.date)
      FROM event_staff es JOIN events e ON e.id = es.event_id
      WHERE es.staff_id = s.id AND es.revoked_at IS NULL
    ), '[]'::json) AS events,
    (SELECT COUNT(*) FROM tickets t WHERE t.scanned_by_staff = s.id)::int AS scan_count
  FROM staff s JOIN organizers o ON o.id = s.organizer_id
  WHERE true
    ${f.id !== undefined ? sql`AND s.id = ${f.id}` : sql``}
    ${f.organizerId !== undefined ? sql`AND s.organizer_id = ${f.organizerId}` : sql``}
  ORDER BY s.is_active DESC, s.name
`;

async function staffFor(actor: Actor, id: number): Promise<Result<StaffRow>> {
  if (!Number.isInteger(id)) return fail(404, "staff not found");
  const [s] = await selectStaff({ id });
  if (!s) return fail(404, "staff not found");
  if (!owns(actor, s.organizer_id)) return notOwner();
  return ok(s);
}

async function eventFor(actor: Actor, id: number) {
  if (!Number.isInteger(id)) return fail(404, "event not found");
  const [e] = await sql<{ id: number; organizer_id: number }[]>`SELECT id, organizer_id FROM events WHERE id = ${id}`;
  if (!e) return fail(404, "event not found");
  if (!owns(actor, e.organizer_id)) return notOwner();
  return ok(e);
}

export const staffAdminService = {
  async list(actor: Actor, organizerId?: number) {
    return ok(await selectStaff({ organizerId: actor.role === "organizer" ? actor.organizerId : organizerId }));
  },

  async create(actor: Actor, input: { name: string; email: string; password: string; organizer_id?: number }) {
    let organizerId: number;
    if (actor.role === "organizer") organizerId = actor.organizerId;
    else if (input.organizer_id === undefined) organizerId = await officialOrganizerId(sql);
    else {
      const [o] = await sql<{ status: string }[]>`SELECT status FROM organizers WHERE id = ${input.organizer_id}`;
      if (!o) return fail(400, "organizer_id: organizer not found", "VALIDATION_ERROR", { field: "organizer_id" });
      if (o.status !== "active") return fail(409, "organizer is not active", "ORGANIZER_SUSPENDED");
      organizerId = input.organizer_id;
    }
    const [taken] = await sql`SELECT 1 FROM staff WHERE email = ${input.email}`;
    if (taken) return fail(409, "email is already used by another staff account", "EMAIL_TAKEN", { field: "email" });
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO staff (organizer_id, name, email, password, created_by_admin)
      VALUES (${organizerId}, ${input.name}, ${input.email}, ${bcrypt.hashSync(input.password, 10)},
              ${actor.role === "admin" ? actor.id : null})
      RETURNING id
    `;
    return staffFor(actor, row.id);
  },

  // Nonaktifkan = deactivated_at dicatat; scan sebelum waktu itu tetap diterima saat sinkron (PLAN-v3 §7.3).
  async update(actor: Actor, id: number, input: { name?: string; password?: string; is_active?: boolean }) {
    const access = await staffFor(actor, id);
    if (!access.ok) return access;
    const s = access.data;
    const toggle = input.is_active === undefined || input.is_active === s.is_active ? null : input.is_active;
    await sql`
      UPDATE staff SET
        name = ${input.name ?? s.name},
        password = ${input.password ? bcrypt.hashSync(input.password, 10) : sql`password`},
        is_active = ${toggle ?? s.is_active},
        deactivated_at = ${toggle === null ? sql`deactivated_at` : toggle ? null : sql`now()`},
        updated_at = now()
      WHERE id = ${id}
    `;
    return staffFor(actor, id);
  },

  // Hapus hanya bila belum pernah scan; selain itu nonaktifkan supaya riwayat scan tetap utuh (keputusan §11 E).
  async remove(actor: Actor, id: number) {
    const access = await staffFor(actor, id);
    if (!access.ok) return access;
    const [used] = await sql`
      SELECT 1 FROM tickets WHERE scanned_by_staff = ${id} UNION ALL SELECT 1 FROM scan_conflicts WHERE scanned_by_staff = ${id} LIMIT 1
    `;
    if (used) return fail(409, "staff already has scan history; deactivate instead", "VALIDATION_ERROR", { field: "id" });
    await sql`DELETE FROM staff WHERE id = ${id}`;
    return ok({ message: "staff deleted" });
  },

  async eventStaff(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const assigned = await sql<{ id: number; name: string; email: string; is_active: boolean; assigned_at: Date; scan_count: number }[]>`
      SELECT s.id, s.name, s.email, s.is_active, es.assigned_at,
        (SELECT COUNT(*) FROM tickets t JOIN orders o ON o.id = t.order_id
          WHERE t.scanned_by_staff = s.id AND o.event_id = ${eventId})::int AS scan_count
      FROM event_staff es JOIN staff s ON s.id = es.staff_id
      WHERE es.event_id = ${eventId} AND es.revoked_at IS NULL
      ORDER BY s.name
    `;
    const available = await sql<{ id: number; name: string; email: string }[]>`
      SELECT s.id, s.name, s.email FROM staff s
      WHERE s.organizer_id = ${access.data.organizer_id} AND s.is_active
        AND NOT EXISTS (SELECT 1 FROM event_staff es WHERE es.staff_id = s.id AND es.event_id = ${eventId} AND es.revoked_at IS NULL)
      ORDER BY s.name
    `;
    return ok({ assigned, available });
  },

  // Set penugasan aktif = staff_ids. Yang dikeluarkan dicabut (revoked_at = now), bukan dihapus.
  async setEventStaff(actor: Actor, eventId: number, staffIds: number[]) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const organizerId = access.data.organizer_id;
    const ids = [...new Set(staffIds)];
    const result = await sql.begin(async (tx): Promise<Result<null>> => {
      await tx`SELECT id FROM events WHERE id = ${eventId} FOR UPDATE`;
      const valid = ids.length
        ? await tx<{ id: number }[]>`SELECT id FROM staff WHERE id IN ${tx(ids)} AND organizer_id = ${organizerId} AND is_active`
        : [];
      if (valid.length !== ids.length)
        return fail(400, "staff_ids: every staff must be active and belong to the event organizer", "VALIDATION_ERROR", {
          field: "staff_ids",
        });
      await tx`
        UPDATE event_staff SET revoked_at = now()
        WHERE event_id = ${eventId} AND revoked_at IS NULL
          ${ids.length ? tx`AND staff_id NOT IN ${tx(ids)}` : tx``}
      `;
      for (const staffId of ids) {
        await tx`
          INSERT INTO event_staff (event_id, staff_id, organizer_id)
          SELECT ${eventId}, ${staffId}, ${organizerId}
          WHERE NOT EXISTS (SELECT 1 FROM event_staff WHERE event_id = ${eventId} AND staff_id = ${staffId} AND revoked_at IS NULL)
        `;
      }
      return ok(null);
    });
    if (!result.ok) return result;
    return this.eventStaff(actor, eventId);
  },

  // Validasi: scan ganda / ditolak saat sinkron
  async conflicts(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    return ok(
      await sql`
        SELECT sc.id, sc.ticket_id, sc.ticket_code, sc.reason, sc.scanned_at, sc.received_at, sc.device_id,
          COALESCE(sa.name, so.name, ss.name) AS scanned_by_name,
          CASE WHEN sc.scanned_by_staff IS NOT NULL THEN 'staff' WHEN sc.scanned_by_organizer IS NOT NULL THEN 'organizer'
               WHEN sc.scanned_by_admin IS NOT NULL THEN 'admin' END AS scanned_by_role,
          t.scanned_at AS winner_scanned_at, t.scanned_device AS winner_device,
          COALESCE(wa.name, wo.name, ws.name) AS winner_name,
          c.name AS owner_name, tc.name AS category_name
        FROM scan_conflicts sc
        LEFT JOIN admins sa ON sa.id = sc.scanned_by_admin
        LEFT JOIN organizers so ON so.id = sc.scanned_by_organizer
        LEFT JOIN staff ss ON ss.id = sc.scanned_by_staff
        LEFT JOIN tickets t ON t.id = sc.ticket_id
        LEFT JOIN admins wa ON wa.id = t.scanned_by_admin
        LEFT JOIN organizers wo ON wo.id = t.scanned_by_organizer
        LEFT JOIN staff ws ON ws.id = t.scanned_by_staff
        LEFT JOIN customers c ON c.id = t.owner_id
        LEFT JOIN orders o ON o.id = t.order_id
        LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
        WHERE sc.event_id = ${eventId}
        ORDER BY sc.received_at DESC, sc.id DESC
      `
    );
  },

  // Statistik check-in: total, per kategori, per jam (WIB), per petugas/perangkat, jumlah konflik
  async checkinStats(actor: Actor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const [totals] = await sql<{ tickets: number; checked_in: number }[]>`
      SELECT COUNT(*)::int AS tickets, COUNT(*) FILTER (WHERE t.is_scanned)::int AS checked_in
      FROM tickets t JOIN orders o ON o.id = t.order_id WHERE o.event_id = ${eventId}
    `;
    const per_category = await sql`
      SELECT tc.id AS category_id, tc.name, COUNT(t.id)::int AS tickets, COUNT(t.id) FILTER (WHERE t.is_scanned)::int AS checked_in
      FROM ticket_categories tc
      LEFT JOIN orders o ON o.ticket_category_id = tc.id AND o.status = 'paid'
      LEFT JOIN tickets t ON t.order_id = o.id
      WHERE tc.event_id = ${eventId}
      GROUP BY tc.id ORDER BY tc.id
    `;
    const per_hour = await sql`
      SELECT to_char(date_trunc('hour', t.scanned_at AT TIME ZONE 'Asia/Jakarta'), 'YYYY-MM-DD"T"HH24:00') AS hour, COUNT(*)::int AS checked_in
      FROM tickets t JOIN orders o ON o.id = t.order_id
      WHERE o.event_id = ${eventId} AND t.is_scanned
      GROUP BY 1 ORDER BY 1
    `;
    const per_scanner = await sql`
      SELECT COALESCE(sa.name, so.name, ss.name, '-') AS name,
        CASE WHEN t.scanned_by_staff IS NOT NULL THEN 'staff' WHEN t.scanned_by_organizer IS NOT NULL THEN 'organizer' ELSE 'admin' END AS role,
        t.scanned_device AS device, COUNT(*)::int AS checked_in
      FROM tickets t JOIN orders o ON o.id = t.order_id
      LEFT JOIN admins sa ON sa.id = t.scanned_by_admin
      LEFT JOIN organizers so ON so.id = t.scanned_by_organizer
      LEFT JOIN staff ss ON ss.id = t.scanned_by_staff
      WHERE o.event_id = ${eventId} AND t.is_scanned
      GROUP BY 1, 2, 3 ORDER BY checked_in DESC
    `;
    const [conf] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM scan_conflicts WHERE event_id = ${eventId}`;
    return ok({ ...totals, not_checked_in: totals.tickets - totals.checked_in, per_category, per_hour, per_scanner, conflicts: conf.n });
  },
};
