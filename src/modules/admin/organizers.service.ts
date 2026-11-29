import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { sendOrganizerDecisionEmail, type OrganizerDecision } from "../../utils/email";

// Verifikasi EO oleh admin (PLAN-v3 §3.3): setujui / tolak (alasan) / suspend (alasan) / aktifkan lagi.
// Setiap keputusan dikirim ke email EO. Suspend langsung berlaku karena backstageAuth membaca status dari DB.

export type OrganizerStatus = "pending" | "active" | "rejected" | "suspended";

type OrganizerListRow = {
  id: number;
  name: string;
  email: string;
  status: OrganizerStatus;
  is_official: boolean;
  whatsapp: string;
  event_types: string;
  social_link: string;
  email_verified_at: Date | null;
  reviewed_at: Date | null;
  reviewed_by_name: string | null;
  rejection_reason: string;
  suspended_at: Date | null;
  suspension_reason: string;
  created_at: Date;
  event_count: number;
  staff_count: number;
};

const selectOrganizers = (f: { id?: number; status?: string; q?: string }) => sql<OrganizerListRow[]>`
  SELECT o.id, o.name, o.email, o.status, o.is_official, o.whatsapp, o.event_types, o.social_link,
    o.email_verified_at, o.reviewed_at, a.name AS reviewed_by_name, o.rejection_reason,
    o.suspended_at, o.suspension_reason, o.created_at,
    (SELECT COUNT(*) FROM events e WHERE e.organizer_id = o.id)::int AS event_count,
    (SELECT COUNT(*) FROM staff s WHERE s.organizer_id = o.id)::int AS staff_count
  FROM organizers o
  LEFT JOIN admins a ON a.id = o.reviewed_by
  WHERE true
    ${f.id !== undefined ? sql`AND o.id = ${f.id}` : sql``}
    ${f.status ? sql`AND o.status = ${f.status}` : sql``}
    ${f.q ? sql`AND (o.name ILIKE ${`%${f.q}%`} OR o.email ILIKE ${`%${f.q}%`})` : sql``}
  ORDER BY o.is_official DESC, (o.status = 'pending' AND o.email_verified_at IS NOT NULL) DESC, o.created_at DESC
`;

async function notify(o: { email: string; name: string }, decision: OrganizerDecision, reason = "") {
  try {
    await sendOrganizerDecisionEmail(o.email, o.name, decision, reason);
  } catch (e) {
    // keputusan tetap tersimpan; kegagalan email dicatat di log server
    console.error(`gagal mengirim email keputusan EO (${decision}):`, e);
  }
}

type Transition = {
  from: OrganizerStatus;
  decision: OrganizerDecision;
  needsVerifiedEmail?: boolean;
};

const TRANSITIONS: Record<"approve" | "reject" | "suspend" | "unsuspend", Transition> = {
  approve: { from: "pending", decision: "approved", needsVerifiedEmail: true },
  reject: { from: "pending", decision: "rejected" },
  suspend: { from: "active", decision: "suspended" },
  unsuspend: { from: "suspended", decision: "unsuspended" },
};

export const organizersService = {
  async list(status?: string, q?: string) {
    return ok(await selectOrganizers({ status, q }));
  },

  async get(id: number): Promise<Result<OrganizerListRow>> {
    const [o] = await selectOrganizers({ id });
    if (!o) return fail(404, "organizer not found");
    return ok(o);
  },

  async decide(
    adminId: number,
    id: number,
    action: keyof typeof TRANSITIONS,
    reason = ""
  ): Promise<Result<OrganizerListRow>> {
    const t = TRANSITIONS[action];
    const result = await sql.begin(async (tx): Promise<Result<{ email: string; name: string }>> => {
      const [o] = await tx<{ id: number; email: string; name: string; status: string; is_official: boolean; email_verified_at: Date | null }[]>`
        SELECT id, email, name, status, is_official, email_verified_at FROM organizers WHERE id = ${id} FOR UPDATE
      `;
      if (!o) return fail(404, "organizer not found");
      if (o.is_official) return fail(409, "Wavy Official cannot be changed", "FORBIDDEN");
      if (o.status !== t.from)
        return fail(409, `organizer status is ${o.status}, expected ${t.from}`, "ORGANIZER_NOT_PENDING", { status: o.status });
      if (t.needsVerifiedEmail && !o.email_verified_at)
        return fail(409, "organizer has not verified the email yet", "EMAIL_NOT_VERIFIED");

      if (action === "approve") {
        await tx`UPDATE organizers SET status = 'active', reviewed_at = now(), reviewed_by = ${adminId}, rejection_reason = '', updated_at = now() WHERE id = ${id}`;
      } else if (action === "reject") {
        await tx`UPDATE organizers SET status = 'rejected', reviewed_at = now(), reviewed_by = ${adminId}, rejection_reason = ${reason}, updated_at = now() WHERE id = ${id}`;
      } else if (action === "suspend") {
        await tx`UPDATE organizers SET status = 'suspended', suspended_at = now(), suspension_reason = ${reason}, updated_at = now() WHERE id = ${id}`;
      } else {
        await tx`UPDATE organizers SET status = 'active', suspended_at = NULL, suspension_reason = '', updated_at = now() WHERE id = ${id}`;
      }
      return ok({ email: o.email, name: o.name });
    });
    if (!result.ok) return result;
    await notify(result.data, t.decision, reason);
    return this.get(id);
  },

  // Pengguna platform: EO, pelanggan, staff (dengan EO-nya)
  async users(type: "organizer" | "customer" | "staff", q?: string) {
    const like = q ? `%${q}%` : null;
    if (type === "organizer") return ok(await selectOrganizers({ q }));
    if (type === "customer") {
      return ok(
        await sql`
          SELECT c.id, c.name, c.email, c.phone, c.created_at,
            (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id)::int AS order_count,
            (SELECT COUNT(*) FROM tickets t WHERE t.owner_id = c.id)::int AS ticket_count
          FROM customers c
          WHERE ${like === null ? sql`true` : sql`(c.name ILIKE ${like} OR c.email ILIKE ${like})`}
          ORDER BY c.id DESC
        `
      );
    }
    return ok(
      await sql`
        SELECT s.id, s.name, s.email, s.is_active, s.deactivated_at, s.created_at,
          s.organizer_id, o.name AS organizer_name,
          (SELECT COUNT(*) FROM event_staff es WHERE es.staff_id = s.id AND es.revoked_at IS NULL)::int AS assigned_events
        FROM staff s JOIN organizers o ON o.id = s.organizer_id
        WHERE ${like === null ? sql`true` : sql`(s.name ILIKE ${like} OR s.email ILIKE ${like})`}
        ORDER BY s.id DESC
      `
    );
  },

  async counts() {
    const rows = await sql<{ status: OrganizerStatus; n: number; waiting: number }[]>`
      SELECT status, COUNT(*)::int AS n,
        COUNT(*) FILTER (WHERE status = 'pending' AND email_verified_at IS NOT NULL)::int AS waiting
      FROM organizers WHERE NOT is_official GROUP BY status
    `;
    const by = { pending: 0, active: 0, rejected: 0, suspended: 0 };
    let waiting = 0;
    for (const r of rows) {
      by[r.status] = r.n;
      waiting += r.waiting;
    }
    const [{ staff }] = await sql<{ staff: number }[]>`SELECT COUNT(*)::int AS staff FROM staff WHERE is_active`;
    return { organizers_by_status: by, organizers_awaiting_review: waiting, active_staff_count: staff };
  },
};
