import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { markOrderPaid } from "../src/utils/order-payment";
import { call, createAdmin, createCustomer, insertPendingOrder, sql } from "./helpers";

// PLAN-v3 §3.4, §7: staff dibuat EO/admin, ditugaskan per event, manifest data minimum,
// sinkron batch idempoten + first-scan-wins, scan ganda tercatat, staff nonaktif per waktu scan.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();

async function setup(ticketCount = 2) {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES (${`EO ${uniq()}`}, ${`eo-${uniq()}@test.local`}, 'x', 'active', now()) RETURNING id
  `;
  const eo = { id: o.id, token: signBackstage("organizer", o.id) };
  const [artist] = await sql<{ id: number }[]>`INSERT INTO artists (organizer_id, name) VALUES (${eo.id}, 'Band') RETURNING id`;
  const [event] = await sql<{ id: number }[]>`
    INSERT INTO events (organizer_id, artist_id, title, date, status, description)
    VALUES (${eo.id}, ${artist.id}, 'Konser Gate', now() + interval '2 hours', 'published', 'x') RETURNING id
  `;
  const [cat] = await sql<{ id: number }[]>`
    INSERT INTO ticket_categories (event_id, name, price, quota) VALUES (${event.id}, 'Festival', 100, 50) RETURNING id
  `;
  const customer = await createCustomer();
  await sql`UPDATE customers SET name = 'Rina Pemilik', phone = '0812' WHERE id = ${customer.id}`;
  const orderId = await insertPendingOrder(customer.id, event.id, cat.id, ticketCount, 10);
  await sql.begin(async (tx) => {
    const [order] = await tx<any[]>`SELECT * FROM orders WHERE id = ${orderId} FOR UPDATE`;
    await markOrderPaid(tx, order, { method: "manual" });
  });
  await sql`UPDATE orders SET email = 'rahasia@pemilik.test', id_number = '3201000000000001' WHERE id = ${orderId}`;
  const tickets = await sql<{ id: number; code: string; qr_code: string }[]>`SELECT id, code, qr_code FROM tickets WHERE order_id = ${orderId} ORDER BY id`;
  return { eo, eventId: event.id, categoryId: cat.id, orderId, tickets, customer };
}

async function createStaff(token: string, extra: Record<string, unknown> = {}) {
  const email = `staff-${uniq()}@test.local`;
  const res = await call("POST", "/backstage/staff", token, { name: "Petugas Gate", email, password: "gate-12345", ...extra });
  expect(res.status).toBe(201);
  const login = await call("POST", "/staff/login", undefined, { email, password: "gate-12345" });
  expect(login.status).toBe(200);
  return { id: res.body.id as number, email, token: login.body.access_token as string };
}

const assign = (token: string, eventId: number, ids: number[]) => call("PUT", `/backstage/events/${eventId}/staff`, token, { staff_ids: ids });
// penugasan dibuat "kemarin" supaya scan beberapa menit lalu jatuh di dalam masa tugas
const assignedSinceYesterday = async (token: string, eventId: number, ids: number[]) => {
  const res = await assign(token, eventId, ids);
  await sql`UPDATE event_staff SET assigned_at = now() - interval '1 day' WHERE event_id = ${eventId} AND revoked_at IS NULL`;
  return res;
};

const scan = (code: string, eventId: number, scanned_at: string) => ({
  client_scan_id: crypto.randomUUID(),
  ticket_code: code,
  event_id: eventId,
  scanned_at,
});

describe("staff di Backstage", () => {
  test("EO membuat & menugaskan staff miliknya; staff EO lain ditolak; EO lain 403", async () => {
    const a = await setup();
    const b = await setup();
    const staffA = await createStaff(a.eo.token);
    const staffB = await createStaff(b.eo.token);
    expect((await assign(a.eo.token, a.eventId, [staffB.id])).status).toBe(400);
    const ok = await assign(a.eo.token, a.eventId, [staffA.id]);
    expect(ok.body.assigned.map((s: any) => s.id)).toEqual([staffA.id]);
    expect((await call("PATCH", `/backstage/staff/${staffA.id}`, b.eo.token, { name: "Ambil" })).status).toBe(403);
    expect((await assign(b.eo.token, a.eventId, [])).status).toBe(403);
    const list = await call("GET", "/backstage/staff", a.eo.token);
    expect(list.body.map((s: any) => s.id)).toEqual([staffA.id]);
    expect(list.body[0].events.map((e: any) => e.id)).toEqual([a.eventId]);
  });

  test("admin membuat staff untuk EO mana pun & melihat semua", async () => {
    const a = await setup();
    const admin = await createAdmin();
    const s = await createStaff(admin.token, { organizer_id: a.eo.id });
    const [row] = await sql<{ organizer_id: number; created_by_admin: number }[]>`SELECT organizer_id, created_by_admin FROM staff WHERE id = ${s.id}`;
    expect(row).toEqual({ organizer_id: a.eo.id, created_by_admin: admin.id });
    expect((await assign(admin.token, a.eventId, [s.id])).status).toBe(200);
  });

  test("token staff tidak berlaku di Backstage; token pelanggan tidak berlaku di /staff", async () => {
    const a = await setup();
    const s = await createStaff(a.eo.token);
    expect((await call("GET", "/backstage/events", s.token)).status).toBe(401);
    expect((await call("GET", "/staff/events", a.customer.token)).status).toBe(401);
  });
});

describe("app staff: event tugas & manifest", () => {
  test("hanya event yang ditugaskan; manifest berisi data minimum (tanpa email/telepon/NIK)", async () => {
    const a = await setup();
    const other = await setup();
    const s = await createStaff(a.eo.token);
    await assign(a.eo.token, a.eventId, [s.id]);
    const events = await call("GET", "/staff/events", s.token);
    expect(events.body.map((e: any) => e.id)).toEqual([a.eventId]);

    const m = await call("GET", `/staff/events/${a.eventId}/manifest`, s.token);
    expect(m.status).toBe(200);
    expect(m.body.keys[0].alg).toBe("Ed25519");
    expect(m.body.tickets).toHaveLength(2);
    expect(Object.keys(m.body.tickets[0]).sort()).toEqual(["category", "code", "id", "owner_name", "scanned_at", "seat_number", "seat_row", "seat_section", "status"]);
    expect(m.body.tickets[0]).toMatchObject({ category: "Festival", owner_name: "Rina Pemilik", status: "valid" });
    const raw = JSON.stringify(m.body);
    for (const secret of ["rahasia@pemilik.test", "3201000000000001", "0812"]) expect(raw).not.toContain(secret);

    const denied = await call("GET", `/staff/events/${other.eventId}/manifest`, s.token);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("NOT_ASSIGNED");
  });
});

describe("POST /staff/sync", () => {
  test("diterima, idempoten, scan kedua -> already_scanned (tercatat & tampil di Validasi)", async () => {
    const a = await setup();
    const s1 = await createStaff(a.eo.token);
    const s2 = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [s1.id, s2.id]);
    const first = scan(a.tickets[0].code, a.eventId, at(-10));
    const r1 = await call("POST", "/staff/sync", s1.token, { device_id: "hp-1", scans: [first] });
    expect(r1.body.results[0]).toMatchObject({ status: "accepted", ticket_id: a.tickets[0].id });
    // kirim ulang batch yang sama (mis. koneksi putus sebelum jawaban diterima)
    const again = await call("POST", "/staff/sync", s1.token, { device_id: "hp-1", scans: [first] });
    expect(again.body.results[0].status).toBe("accepted");
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM scan_conflicts WHERE event_id = ${a.eventId}`;
    expect(n).toBe(0);

    const second = await call("POST", "/staff/sync", s2.token, { device_id: "hp-2", scans: [scan(a.tickets[0].code, a.eventId, at(-5))] });
    expect(second.body.results[0]).toMatchObject({ status: "rejected", reason: "already_scanned" });
    const conflicts = await call("GET", `/backstage/events/${a.eventId}/scan-conflicts`, a.eo.token);
    expect(conflicts.body).toHaveLength(1);
    expect(conflicts.body[0]).toMatchObject({ reason: "already_scanned", device_id: "hp-2", winner_device: "hp-1", owner_name: "Rina Pemilik" });

    const [t] = await sql<{ scanned_by_staff: number; scanned_device: string }[]>`SELECT scanned_by_staff, scanned_device FROM tickets WHERE id = ${a.tickets[0].id}`;
    expect(t).toEqual({ scanned_by_staff: s1.id, scanned_device: "hp-1" });
  });

  test("first-scan-wins: scan lebih awal yang disinkron belakangan menggantikan pemenang (termasuk scan web)", async () => {
    const a = await setup();
    const s1 = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [s1.id]);
    // scan web oleh EO sekarang
    const web = await call("POST", "/backstage/scan/validate", a.eo.token, { qr_code: a.tickets[1].qr_code, event_id: a.eventId });
    expect(web.status).toBe(200);
    // HP offline sudah memindai 3 menit lalu, baru sinkron sekarang
    const late = await call("POST", "/staff/sync", s1.token, { device_id: "hp-offline", scans: [scan(a.tickets[1].code, a.eventId, at(-3))] });
    expect(late.body.results[0].status).toBe("accepted");
    const [t] = await sql<{ scanned_by_staff: number; scanned_by_organizer: number | null; scanned_device: string }[]>`
      SELECT scanned_by_staff, scanned_by_organizer, scanned_device FROM tickets WHERE id = ${a.tickets[1].id}
    `;
    expect(t).toEqual({ scanned_by_staff: s1.id, scanned_by_organizer: null, scanned_device: "hp-offline" });
    const [c] = await sql<{ reason: string; scanned_by_organizer: number; device_id: string }[]>`
      SELECT reason, scanned_by_organizer, device_id FROM scan_conflicts WHERE ticket_id = ${a.tickets[1].id}
    `;
    expect(c).toEqual({ reason: "lost_first_scan", scanned_by_organizer: a.eo.id, device_id: "web" });
    const stats = await call("GET", `/backstage/events/${a.eventId}/stats/checkin`, a.eo.token);
    expect(stats.body).toMatchObject({ tickets: 2, checked_in: 1, conflicts: 1 });
  });

  test("tiket refund -> revoked; kode/event salah -> wrong_event / unknown_event", async () => {
    const a = await setup(1);
    const b = await setup(1);
    const s = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [s.id]);
    const code = a.tickets[0].code;
    expect((await call("POST", `/backstage/orders/${a.orderId}/refund`, a.eo.token)).status).toBe(200);
    const res = await call("POST", "/staff/sync", s.token, {
      device_id: "hp",
      scans: [scan(code, a.eventId, at(-1)), scan(b.tickets[0].code, a.eventId, at(-1)), scan(code, b.eventId, at(-1))],
    });
    expect(res.body.results.map((r: any) => r.reason)).toEqual(["revoked", "wrong_event", "unknown_event"]);
    // refund -> tiket hilang dari manifest
    expect((await call("GET", `/staff/events/${a.eventId}/manifest`, s.token)).body.tickets).toEqual([]);
  });

  test("staff dinonaktifkan: scan sebelum penonaktifan diterima, sesudahnya staff_inactive; token penuh ditolak, login dapat token sync", async () => {
    const a = await setup();
    const s = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [s.id]);
    const before = scan(a.tickets[0].code, a.eventId, at(-30));
    const off = await call("PATCH", `/backstage/staff/${s.id}`, a.eo.token, { is_active: false });
    expect(off.body).toMatchObject({ is_active: false });
    expect((await call("GET", "/staff/events", s.token)).body.error.code).toBe("STAFF_INACTIVE");

    const relog = await call("POST", "/staff/login", undefined, { email: s.email, password: "gate-12345" });
    expect(relog.body).toMatchObject({ scope: "sync", inactive: true });
    expect((await call("GET", `/staff/events/${a.eventId}/manifest`, relog.body.access_token)).status).toBe(403);

    const after = scan(a.tickets[1].code, a.eventId, at(1));
    const res = await call("POST", "/staff/sync", relog.body.access_token, { device_id: "hp", scans: [before, after] });
    expect(res.body.inactive).toBe(true);
    expect(res.body.results.map((r: any) => r.status)).toEqual(["accepted", "rejected"]);
    // waktu scan dari masa depan dibatasi ke "sekarang" (tetap sesudah penonaktifan)
    expect(res.body.results[1].reason).toBe("staff_inactive");
  });

  test("penugasan dicabut: scan sebelum pencabutan diterima, sesudahnya not_assigned", async () => {
    const a = await setup();
    const s = await createStaff(a.eo.token);
    await assign(a.eo.token, a.eventId, [s.id]);
    const before = scan(a.tickets[0].code, a.eventId, new Date().toISOString());
    await Bun.sleep(20);
    await assign(a.eo.token, a.eventId, []);
    await Bun.sleep(20);
    const after = scan(a.tickets[1].code, a.eventId, new Date().toISOString());
    const res = await call("POST", "/staff/sync", s.token, { device_id: "hp", scans: [before, after] });
    expect(res.body.results.map((r: any) => r.reason ?? r.status)).toEqual(["accepted", "not_assigned"]);
    expect((await call("GET", "/staff/events", s.token)).body).toEqual([]);
  });

  test("validasi batch: client_scan_id wajib uuid, maks 500 item", async () => {
    const a = await setup(1);
    const s = await createStaff(a.eo.token);
    const bad = await call("POST", "/staff/sync", s.token, { device_id: "hp", scans: [{ ...scan("X", a.eventId, at(0)), client_scan_id: "1" }] });
    expect(bad.status).toBe(400);
    const many = Array.from({ length: 501 }, () => scan("X", a.eventId, at(0)));
    expect((await call("POST", "/staff/sync", s.token, { device_id: "hp", scans: many })).status).toBe(400);
  });
});

describe("mode staff web: scan online & riwayat", () => {
  test("QR valid -> diterima; scan ulang -> ALREADY_SCANNED & tercatat; kode manual; riwayat urut terbaru", async () => {
    const a = await setup();
    const staff = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [staff.id]);
    const [t1, t2] = a.tickets;

    const first = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { qr_code: t1.qr_code });
    expect(first.status).toBe(200);
    expect(first.body.result).toBe("valid");
    expect(first.body.ticket).toMatchObject({ code: t1.code, owner_name: "Rina Pemilik", category_name: "Festival" });
    expect(first.body.ticket.email).toBeUndefined();

    const again = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { qr_code: t1.qr_code });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ALREADY_SCANNED");
    expect(again.body.error.scanned_at).toBeTruthy();
    const [conflict] = await sql`SELECT reason, device_id FROM scan_conflicts WHERE ticket_code = ${t1.code}`;
    expect(conflict).toMatchObject({ reason: "already_scanned", device_id: "web" });

    const manual = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { code: t2.code.toLowerCase() });
    expect(manual.status).toBe(200);
    const [row] = await sql`SELECT is_scanned, scanned_by_staff, scanned_device FROM tickets WHERE id = ${t2.id}`;
    expect(row).toMatchObject({ is_scanned: true, scanned_by_staff: staff.id, scanned_device: "web" });

    const history = await call("GET", `/staff/scans?event_id=${a.eventId}`, staff.token);
    expect(history.status).toBe(200);
    expect(history.body.map((h: any) => [h.code, h.status])).toEqual([
      [t2.code, "valid"],
      [t1.code, "rejected"],
      [t1.code, "valid"],
    ]);
  });

  test("QR palsu, tiket tidak ada, tiket event lain, staff tidak bertugas", async () => {
    const a = await setup();
    const b = await setup();
    const staff = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [staff.id]);

    const fake = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { qr_code: "WAVY1.palsu.palsu" });
    expect(fake.status).toBe(400);
    expect(fake.body.error.code).toBe("INVALID_QR");
    const missing = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { code: "TIDAKADA" });
    expect(missing.body.error.code).toBe("TICKET_NOT_FOUND");
    // tiket event EO lain: ditolak sebagai tiket event lain, tidak menandai tiketnya
    const other = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { code: b.tickets[0].code });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("WRONG_EVENT");
    const [tk] = await sql`SELECT is_scanned FROM tickets WHERE id = ${b.tickets[0].id}`;
    expect(tk.is_scanned).toBe(false);

    const notMine = await call("POST", `/staff/events/${b.eventId}/scan`, staff.token, { code: b.tickets[0].code });
    expect(notMine.status).toBe(403);
    expect(notMine.body.error.code).toBe("NOT_ASSIGNED");
  });

  test("event sudah selesai -> EVENT_ENDED", async () => {
    const a = await setup();
    const staff = await createStaff(a.eo.token);
    await assignedSinceYesterday(a.eo.token, a.eventId, [staff.id]);
    await sql`UPDATE events SET date = now() - interval '2 days' WHERE id = ${a.eventId}`;
    const res = await call("POST", `/staff/events/${a.eventId}/scan`, staff.token, { code: a.tickets[0].code });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("EVENT_ENDED");
  });
});
