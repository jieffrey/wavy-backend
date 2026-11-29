import { describe, expect, test } from "bun:test";
import { createCustomer, createEventWithCategory, sql } from "./helpers";

// Migration 002 (PLAN-v3 §1): aturan kepemilikan & audit ditegakkan database, bukan hanya service.

const rejects = async (q: Promise<unknown>, pattern: RegExp) => {
  let message = "";
  try {
    await q;
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toMatch(pattern);
};

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function insertOrganizer(status = "active") {
  const [row] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES ('EO Test', ${`eo-${uniq()}@test.local`}, 'x', ${status}, now()) RETURNING id
  `;
  return row.id;
}

async function insertStaff(organizerId: number) {
  const [row] = await sql<{ id: number }[]>`
    INSERT INTO staff (organizer_id, name, email, password) VALUES (${organizerId}, 'Staff', ${`st-${uniq()}@test.local`}, 'x')
    RETURNING id
  `;
  return row.id;
}

describe("skema v3", () => {
  test("Wavy Official ada tepat satu, aktif, tanpa password; tidak bisa dibuat kedua", async () => {
    const rows = await sql<{ status: string; password: string | null }[]>`SELECT status, password FROM organizers WHERE is_official`;
    expect([...rows]).toEqual([{ status: "active", password: null }]);
    await rejects(
      sql`INSERT INTO organizers (name, email, status, is_official) VALUES ('Dua', ${`o-${uniq()}@x.id`}, 'active', true)`,
      /organizers_one_official/
    );
  });

  test("CHECK organizers: password wajib (non-official), ditolak wajib alasan, suspended wajib suspended_at, aktif wajib email terverifikasi", async () => {
    await rejects(sql`INSERT INTO organizers (name, email) VALUES ('A', ${`a-${uniq()}@x.id`})`, /organizers_password_check/);
    const id = await insertOrganizer("pending");
    await rejects(sql`UPDATE organizers SET status = 'rejected' WHERE id = ${id}`, /organizers_rejected_reason/);
    await rejects(sql`UPDATE organizers SET status = 'suspended' WHERE id = ${id}`, /organizers_suspended_at/);
    await rejects(
      sql`UPDATE organizers SET status = 'active', email_verified_at = NULL WHERE id = ${id}`,
      /organizers_active_verified/
    );
  });

  test("event: headliner wajib artis milik EO yang sama (FK komposit)", async () => {
    const ev = await createEventWithCategory();
    const other = await insertOrganizer();
    await rejects(sql`UPDATE events SET organizer_id = ${other} WHERE id = ${ev.eventId}`, /events_artist_organizer_fkey/);
  });

  test("event_staff: staff EO lain tidak bisa ditugaskan; penugasan aktif ganda ditolak", async () => {
    const ev = await createEventWithCategory();
    const other = await insertOrganizer();
    const foreign = await insertStaff(other);
    await rejects(
      sql`INSERT INTO event_staff (event_id, staff_id, organizer_id) VALUES (${ev.eventId}, ${foreign}, ${ev.organizerId})`,
      /event_staff_staff_fkey/
    );
    await rejects(
      sql`INSERT INTO event_staff (event_id, staff_id, organizer_id) VALUES (${ev.eventId}, ${foreign}, ${other})`,
      /event_staff_event_fkey/
    );
    const own = await insertStaff(ev.organizerId);
    await sql`INSERT INTO event_staff (event_id, staff_id, organizer_id) VALUES (${ev.eventId}, ${own}, ${ev.organizerId})`;
    await rejects(
      sql`INSERT INTO event_staff (event_id, staff_id, organizer_id) VALUES (${ev.eventId}, ${own}, ${ev.organizerId})`,
      /event_staff_active_key/
    );
  });

  test("staff: is_active selaras deactivated_at", async () => {
    const ev = await createEventWithCategory();
    const id = await insertStaff(ev.organizerId);
    await rejects(sql`UPDATE staff SET is_active = false WHERE id = ${id}`, /staff_active_check/);
    await sql`UPDATE staff SET is_active = false, deactivated_at = now() WHERE id = ${id}`;
  });

  test("tiket: kode otomatis 12 karakter unik; scan konsisten; satu pencatat scan", async () => {
    const ev = await createEventWithCategory();
    const customer = await createCustomer();
    const [order] = await sql<{ id: number }[]>`
      INSERT INTO orders (customer_id, event_id, ticket_category_id, quantity, total_price, status, paid_at)
      VALUES (${customer.id}, ${ev.eventId}, ${ev.categoryId}, 1, 1, 'paid', now()) RETURNING id
    `;
    const [t] = await sql<{ id: number; code: string }[]>`
      INSERT INTO tickets (order_id, owner_id, qr_code) VALUES (${order.id}, ${customer.id}, ${`qr-${uniq()}`}) RETURNING id, code
    `;
    expect(t.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
    await rejects(sql`UPDATE tickets SET is_scanned = true WHERE id = ${t.id}`, /tickets_scanned_consistent/);
    const staff = await insertStaff(ev.organizerId);
    await rejects(
      sql`UPDATE tickets SET is_scanned = true, scanned_at = now(), scanned_by_staff = ${staff}, scanned_by_admin = ${ev.admin.id}
          WHERE id = ${t.id}`,
      /tickets_scanned_by_one/
    );
  });

  test("galeri & S&K: url wajib http(s), terms wajib array, kategori periode valid", async () => {
    const ev = await createEventWithCategory();
    await rejects(
      sql`INSERT INTO event_images (event_id, url, sort_order) VALUES (${ev.eventId}, 'javascript:alert(1)', 0)`,
      /event_images_url_check/
    );
    await rejects(sql`UPDATE events SET terms = '{}'::jsonb WHERE id = ${ev.eventId}`, /events_terms_array/);
    await rejects(
      sql`UPDATE ticket_categories SET sales_start_at = now(), sales_end_at = now() - interval '1 day' WHERE id = ${ev.categoryId}`,
      /ticket_categories_sales_window_check/
    );
  });

  test("OTP verifikasi EO tidak bisa dipakai login pelanggan", async () => {
    const email = `dual-${uniq()}@test.local`;
    await sql`
      INSERT INTO otp_codes (email, code, expires_at, purpose) VALUES (${email}, '123456', LOCALTIMESTAMP + interval '5 minutes', 'organizer_verify')
    `;
    const { call } = await import("./helpers");
    const res = await call("POST", "/auth/verify-otp", undefined, { email, code: "123456" });
    expect(res.status).toBe(401);
  });
});
