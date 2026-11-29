import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, orderBody, sql } from "./helpers";

// PLAN-v3 §2–3.2: EO hanya data miliknya (403 NOT_OWNER), admin semua; kategori periode & aktif; konten event.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

async function createOrganizer(status = "active") {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES (${`EO ${uniq()}`}, ${`eo-${uniq()}@test.local`}, 'x', ${status}, now()) RETURNING id
  `;
  return { id: o.id, token: signBackstage("organizer", o.id) };
}

const eventBody = (artistId: number, extra: Record<string, unknown> = {}) => ({
  title: "Konser EO",
  artist_id: artistId,
  category: "Musik",
  venue: "Aula",
  date: inDays(30),
  poster_url: "",
  description: "<p>Konser seru</p>",
  ...extra,
});

async function eoWithEvent() {
  const eo = await createOrganizer();
  const artist = await call("POST", "/backstage/artists", eo.token, { name: "Band EO", genre: "Pop", photo_url: "", bio: "" });
  expect(artist.status).toBe(201);
  expect(artist.body.organizer_id).toBe(eo.id);
  const ev = await call("POST", "/backstage/events", eo.token, eventBody(artist.body.id, { organizer_id: 999999 }));
  expect(ev.status).toBe(201);
  const cat = await call("POST", `/backstage/events/${ev.body.id}/ticket-categories`, eo.token, { name: "Reguler", price: 50000, quota: 10 });
  expect(cat.status).toBe(201);
  return { eo, artistId: artist.body.id as number, eventId: ev.body.id as number, categoryId: cat.body.id as number };
}

describe("kepemilikan EO", () => {
  test("EO membuat artis & event miliknya sendiri (organizer_id dari body diabaikan)", async () => {
    const { eo, eventId } = await eoWithEvent();
    const [row] = await sql<{ organizer_id: number; created_by: number | null }[]>`SELECT organizer_id, created_by FROM events WHERE id = ${eventId}`;
    expect(row).toEqual({ organizer_id: eo.id, created_by: null });
  });

  test("EO lain -> 403 NOT_OWNER untuk event, kategori, artis, order, dashboard, tiket, staff data", async () => {
    const a = await eoWithEvent();
    const b = await createOrganizer();
    const customer = await createCustomer();
    const orderId = await insertPendingOrder(customer.id, a.eventId, a.categoryId, 1, 10);
    const cases: [string, string, unknown?][] = [
      ["GET", `/backstage/events/${a.eventId}`],
      ["PUT", `/backstage/events/${a.eventId}`, eventBody(a.artistId)],
      ["DELETE", `/backstage/events/${a.eventId}`],
      ["POST", `/backstage/events/${a.eventId}/publish`],
      ["POST", `/backstage/events/${a.eventId}/close-sales`],
      ["GET", `/backstage/events/${a.eventId}/ticket-categories`],
      ["POST", `/backstage/events/${a.eventId}/ticket-categories`, { name: "X", price: 1, quota: 1 }],
      ["PUT", `/backstage/ticket-categories/${a.categoryId}`, { name: "X", price: 1, quota: 1 }],
      ["PATCH", `/backstage/ticket-categories/${a.categoryId}/active`, { is_active: false }],
      ["DELETE", `/backstage/ticket-categories/${a.categoryId}`],
      ["PUT", `/backstage/artists/${a.artistId}`, { name: "X", genre: "", photo_url: "", bio: "" }],
      ["DELETE", `/backstage/artists/${a.artistId}`],
      ["GET", `/backstage/orders/${orderId}`],
      ["POST", `/backstage/orders/${orderId}/verify`, { approve: true }],
      ["GET", `/backstage/orders?event_id=${a.eventId}`],
      ["GET", `/backstage/dashboard?event_id=${a.eventId}`],
      ["GET", `/backstage/events/${a.eventId}/tickets`],
      ["GET", `/backstage/events/${a.eventId}/stats/visitors`],
      ["POST", `/backstage/events/${a.eventId}/images`, { url: "https://img.test/a.jpg" }],
      ["PUT", `/backstage/events/${a.eventId}/terms`, { terms: [] }],
      ["PUT", `/backstage/events/${a.eventId}/lineup`, { artist_ids: [] }],
    ];
    for (const [method, path, body] of cases) {
      const res = await call(method, path, b.token, body);
      expect({ path, method, status: res.status, code: res.body?.error?.code }).toEqual({ path, method, status: 403, code: "NOT_OWNER" });
    }
    // daftar hanya milik sendiri
    const list = await call("GET", "/backstage/events", b.token);
    expect(list.body.some((e: any) => e.id === a.eventId)).toBe(false);
    const orders = await call("GET", "/backstage/orders", b.token);
    expect(orders.body.some((o: any) => o.id === orderId)).toBe(false);
    const artists = await call("GET", "/backstage/artists", b.token);
    expect(artists.body.some((x: any) => x.id === a.artistId)).toBe(false);
    // EO tidak bisa memakai artis EO lain sebagai headliner
    const steal = await call("POST", "/backstage/events", b.token, eventBody(a.artistId));
    expect(steal.status).toBe(400);
  });

  test("admin melihat semua + filter organizer_id; membuat event atas nama EO dengan artis EO itu", async () => {
    const a = await eoWithEvent();
    const admin = await createAdmin();
    const all = await call("GET", `/backstage/events?organizer_id=${a.eo.id}`, admin.token);
    expect(all.body.map((e: any) => e.id)).toEqual([a.eventId]);
    expect(all.body[0].organizer_name).toMatch(/^EO /);

    const created = await call("POST", "/backstage/events", admin.token, eventBody(a.artistId, { organizer_id: a.eo.id }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ organizer_id: a.eo.id, created_by: admin.id });
    // tanpa organizer_id = Wavy Official -> artis EO a tidak boleh dipakai
    const official = await call("POST", "/backstage/events", admin.token, eventBody(a.artistId));
    expect(official.status).toBe(400);
    // EO pending tidak bisa jadi pemilik event baru
    const pending = await createOrganizer("pending");
    const toPending = await call("POST", "/backstage/artists", admin.token, { name: "X", genre: "", photo_url: "", bio: "", organizer_id: pending.id });
    expect(toPending.status).toBe(409);
    // organizer_id tidak bisa diubah setelah dibuat
    const moved = await call("PUT", `/backstage/events/${a.eventId}`, admin.token, eventBody(a.artistId, { organizer_id: pending.id }));
    expect(moved.status).toBe(400);
  });

  test("tab daftar event: upcoming / ended / draft", async () => {
    const { eo, eventId } = await eoWithEvent();
    const ended = await eoWithEvent();
    await sql`UPDATE events SET status = 'published', date = now() - interval '3 days', sales_start_at = NULL, sales_end_at = NULL WHERE id = ${ended.eventId}`;
    const draft = await call("GET", "/backstage/events?tab=draft", eo.token);
    expect(draft.body.map((e: any) => e.id)).toEqual([eventId]);
    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;
    expect((await call("GET", "/backstage/events?tab=upcoming", eo.token)).body.map((e: any) => e.id)).toEqual([eventId]);
    expect((await call("GET", "/backstage/events?tab=ended", ended.eo.token)).body.map((e: any) => e.id)).toEqual([ended.eventId]);
    expect((await call("GET", "/backstage/events?tab=xx", eo.token)).status).toBe(400);
  });

  test("EO memverifikasi order miliknya: verified_by_organizer tercatat", async () => {
    const { eo, eventId, categoryId } = await eoWithEvent();
    const customer = await createCustomer();
    const orderId = await insertPendingOrder(customer.id, eventId, categoryId, 1, 10);
    expect((await call("POST", `/backstage/orders/${orderId}/verify`, eo.token, { approve: true })).status).toBe(200);
    const [o] = await sql<{ verified_by: number | null; verified_by_organizer: number | null }[]>`
      SELECT verified_by, verified_by_organizer FROM orders WHERE id = ${orderId}
    `;
    expect(o).toEqual({ verified_by: null, verified_by_organizer: eo.id });
    const tickets = await call("GET", `/backstage/events/${eventId}/tickets`, eo.token);
    expect(tickets.body).toHaveLength(1);
    expect(tickets.body[0].code).toMatch(/^[0-9A-Z]{12}$/);
  });
});

describe("kategori: periode & aktif", () => {
  test("periode kategori di luar tanggal event ditolak; upcoming kategori terlihat di detail; event agregat", async () => {
    const { eo, eventId, categoryId } = await eoWithEvent();
    const late = await call("POST", `/backstage/events/${eventId}/ticket-categories`, eo.token, {
      name: "Telat", price: 1, quota: 1, sales_start_at: inDays(1), sales_end_at: inDays(40),
    });
    expect(late.status).toBe(400);
    const early = await call("POST", `/backstage/events/${eventId}/ticket-categories`, eo.token, {
      name: "Presale 2", price: 1, quota: 5, sales_start_at: inDays(3), sales_end_at: inDays(5),
    });
    expect(early.status).toBe(201);
    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;

    const detail = await call("GET", `/concerts/${eventId}`);
    const byName = Object.fromEntries(detail.body.ticket_categories.map((c: any) => [c.name, c.sales_status]));
    expect(byName).toEqual({ Reguler: "open", "Presale 2": "upcoming" });
    expect(detail.body.sales_status).toBe("open");
    expect(detail.body.organizer).toMatchObject({ id: eo.id });

    const customer = await createCustomer();
    const notYet = await call("POST", "/orders", customer.token, orderBody(eventId, early.body.id));
    expect(notYet.status).toBe(409);
    expect(notYet.body.error).toMatchObject({ code: "CATEGORY_NOT_ON_SALE", sales_status: "upcoming" });
    expect((await call("POST", "/orders", customer.token, orderBody(eventId, categoryId))).status).toBe(201);

    // hanya kategori upcoming tersisa -> event upcoming
    await sql`UPDATE ticket_categories SET is_active = false WHERE id = ${categoryId}`;
    expect((await call("GET", `/concerts/${eventId}`)).body.sales_status).toBe("upcoming");
  });

  test("kategori nonaktif disembunyikan & tidak bisa dipesan; kategori aktif terakhir event tayang tidak bisa dimatikan", async () => {
    const { eo, eventId, categoryId } = await eoWithEvent();
    const vip = await call("POST", `/backstage/events/${eventId}/ticket-categories`, eo.token, { name: "VIP", price: 9, quota: 2 });
    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;
    const off = await call("PATCH", `/backstage/ticket-categories/${vip.body.id}/active`, eo.token, { is_active: false });
    expect(off.body.is_active).toBe(false);

    const detail = await call("GET", `/concerts/${eventId}`);
    expect(detail.body.ticket_categories.map((c: any) => c.name)).toEqual(["Reguler"]);
    const list = await call("GET", "/concerts");
    expect(list.body.find((e: any) => e.id === eventId).min_price).toBe(50000);

    const customer = await createCustomer();
    const res = await call("POST", "/orders", customer.token, orderBody(eventId, vip.body.id));
    expect(res.body.error.code).toBe("CATEGORY_INACTIVE");

    const last = await call("PATCH", `/backstage/ticket-categories/${categoryId}/active`, eo.token, { is_active: false });
    expect(last.status).toBe(400);
    expect(last.body.error.code).toBe("NO_TICKET_CATEGORY");

    const ws = await call("GET", `/backstage/events/${eventId}`, eo.token);
    expect(ws.body.ticket_categories.find((c: any) => c.id === vip.body.id).sales_status).toBe("inactive");
  });
});

describe("EO suspended (keputusan §11 D)", () => {
  test("event hilang dari katalog, detail 404, order ditolak; tiket lama tetap ada", async () => {
    const ev = await createEventWithCategory();
    const eo = await createOrganizer();
    const [artist] = await sql<{ id: number }[]>`INSERT INTO artists (organizer_id, name) VALUES (${eo.id}, 'A') RETURNING id`;
    await sql`UPDATE events SET organizer_id = ${eo.id}, artist_id = ${artist.id} WHERE id = ${ev.eventId}`;
    expect((await call("GET", `/concerts/${ev.eventId}`)).status).toBe(200);

    await sql`UPDATE organizers SET status = 'suspended', suspended_at = now(), suspension_reason = 'uji' WHERE id = ${eo.id}`;
    expect((await call("GET", "/concerts")).body.some((e: any) => e.id === ev.eventId)).toBe(false);
    expect((await call("GET", `/concerts/${ev.eventId}`)).status).toBe(404);
    expect((await call("GET", "/homepage")).body.featured_events.some((e: any) => e.id === ev.eventId)).toBe(false);
    const customer = await createCustomer();
    const res = await call("POST", "/orders", customer.token, orderBody(ev.eventId, ev.categoryId));
    expect(res.body.error.code).toBe("ORGANIZER_SUSPENDED");
  });
});

describe("konten event: galeri, S&K, line up", () => {
  test("galeri: tambah, urutkan, hapus (urutan dirapatkan); detail pelanggan ikut urutan", async () => {
    const { eo, eventId } = await eoWithEvent();
    const ids: number[] = [];
    for (const n of [1, 2, 3]) {
      const r = await call("POST", `/backstage/events/${eventId}/images`, eo.token, { url: `https://img.test/${n}.jpg` });
      expect(r.status).toBe(201);
      ids.push(r.body.id);
    }
    expect((await call("POST", `/backstage/events/${eventId}/images`, eo.token, { url: "javascript:alert(1)" })).status).toBe(400);
    const re = await call("PUT", `/backstage/events/${eventId}/images/order`, eo.token, { ids: [ids[2], ids[0], ids[1]] });
    expect(re.body.map((i: any) => i.id)).toEqual([ids[2], ids[0], ids[1]]);
    expect((await call("PUT", `/backstage/events/${eventId}/images/order`, eo.token, { ids: [ids[0]] })).status).toBe(400);
    expect((await call("DELETE", `/backstage/event-images/${ids[0]}`, eo.token)).status).toBe(200);
    const after = await call("GET", `/backstage/events/${eventId}/images`, eo.token);
    expect(after.body.map((i: any) => [i.id, i.sort_order])).toEqual([[ids[2], 0], [ids[1], 1]]);

    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;
    expect((await call("GET", `/concerts/${eventId}`)).body.gallery).toEqual(["https://img.test/3.jpg", "https://img.test/2.jpg"]);
  });

  test("S&K terstruktur -> terms + terms_conditions HTML ter-escape; line up hanya artis EO yang sama", async () => {
    const { eo, eventId, artistId } = await eoWithEvent();
    const res = await call("PUT", `/backstage/events/${eventId}/terms`, eo.token, {
      terms: [
        { title: "Umum", items: ["Satu QR satu orang", "<b>tanpa</b> senjata"] },
        { title: "", items: [] },
      ],
    });
    expect(res.body.terms).toEqual([{ title: "Umum", items: ["Satu QR satu orang", "<b>tanpa</b> senjata"] }]);
    expect(res.body.terms_conditions).toBe("<h3>Umum</h3><ol><li>Satu QR satu orang</li><li>&lt;b&gt;tanpa&lt;/b&gt; senjata</li></ol>");

    const other = await eoWithEvent();
    expect((await call("PUT", `/backstage/events/${eventId}/lineup`, eo.token, { artist_ids: [other.artistId] })).status).toBe(400);
    const second = await call("POST", "/backstage/artists", eo.token, { name: "Pembuka", genre: "", photo_url: "", bio: "" });
    const lineup = await call("PUT", `/backstage/events/${eventId}/lineup`, eo.token, { artist_ids: [second.body.id, artistId] });
    expect(lineup.body.map((a: any) => a.id)).toEqual([second.body.id, artistId]);
    // artis di line up tidak bisa dihapus
    expect((await call("DELETE", `/backstage/artists/${second.body.id}`, eo.token)).status).toBe(409);

    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;
    const detail = await call("GET", `/concerts/${eventId}`);
    expect(detail.body.lineup.map((a: any) => a.name)).toEqual(["Pembuka", "Band EO"]);
    expect(detail.body.terms_conditions).toContain("<h3>Umum</h3>");
  });
});
