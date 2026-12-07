import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { sectionSeats } from "../src/modules/venue/venue.seats";
import { venueLayoutSchema } from "../src/modules/venue/venue.layout";
import { markOrderPaid } from "../src/utils/order-payment";
import { call, createAdmin, createCustomer, createEventWithCategory, orderBody, sql } from "./helpers";

// Pemilihan per kursi (migration 009): kursi dari template, hold 10 menit tanpa double booking, kursi jadi sold
// saat lunas (idempoten), dan mapping yang menyentuh kursi terjual/ditahan ditolak.

type Seat = { section: string; row: number; seat: number };

async function stadiumLayout() {
  const [t] = await sql<{ layout: unknown }[]>`SELECT layout FROM venue_templates WHERE key = 'stadium-outdoor'`;
  return venueLayoutSchema.parse(t.layout);
}

/** event: kategori Reguler (section) di A2, kategori Kursi VIP (seat) di A1. */
async function seatEvent(organizerId?: number) {
  const ev = await createEventWithCategory({ quota: 50, organizerId });
  const [vip] = await sql<{ id: number }[]>`
    INSERT INTO ticket_categories (event_id, name, price, quota, selection_mode)
    VALUES (${ev.eventId}, 'Kursi VIP', 750000, 1, 'seat') RETURNING id
  `;
  const token = signBackstage("admin", (await createAdmin()).id);
  const seatCat = Number(vip.id);
  const res = await call("PUT", `/backstage/events/${ev.eventId}/venue`, token, {
    template_key: "stadium-outdoor",
    sections: [
      { key: "A1", category_id: seatCat },
      { key: "A2", category_id: ev.categoryId },
    ],
  });
  expect(res.status).toBe(200);
  return { ...ev, eventId: Number(ev.eventId), seatCat, token };
}

const hold = (token: string, eventId: number, seats: Seat[]) => call("POST", `/concerts/${eventId}/seats/hold`, token, { seats });
const seatOrder = (eventId: number, categoryId: number, seats: Seat[]) => ({
  ...orderBody(eventId, categoryId, seats.length),
  seats,
});
const A1 = (row: number, seat: number): Seat => ({ section: "A1", row, seat });

describe("kursi dari template", () => {
  test("mapping membuat kursi untuk kategori seat saja; kuota = jumlah kursi; publik tahu tipe kategori", async () => {
    const e = await seatEvent();
    const expected = sectionSeats(await stadiumLayout(), "A1").length;
    expect(expected).toBeGreaterThan(100);
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM event_seats WHERE event_id = ${e.eventId}`;
    expect(n).toBe(expected); // A2 (kategori section) tidak punya kursi
    const [cat] = await sql<{ quota: number }[]>`SELECT quota FROM ticket_categories WHERE id = ${e.seatCat}`;
    expect(cat.quota).toBe(expected);

    const pub = await call("GET", `/concerts/${e.eventId}/venue`);
    expect(pub.body.categories.find((c: { id: number }) => c.id === e.seatCat)).toMatchObject({ selection_mode: "seat", remaining: expected });
    expect(pub.body.categories.find((c: { id: number }) => c.id === Number(e.categoryId)).selection_mode).toBe("section");

    const status = await call("GET", `/concerts/${e.eventId}/seats?section=A1`);
    expect(status.body).toEqual({ section: "A1", sold: [], held: [] });
  });

  test("id event tidak valid -> 404; section wajib", async () => {
    expect((await call("GET", "/concerts/abc/seats?section=A1")).status).toBe(404);
    expect((await call("GET", "/concerts/1/seats")).status).toBe(400);
    expect((await call("GET", "/concerts/abc/seats/status")).status).toBe(404);
  });
});

describe("hold kursi", () => {
  test("hold bersamaan pada kursi yang sama: hanya satu yang berhasil", async () => {
    const e = await seatEvent();
    const customers = await Promise.all(Array.from({ length: 6 }, () => createCustomer()));
    const results = await Promise.all(customers.map((c) => hold(c.token, e.eventId, [A1(1, 5)])));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const losers = results.filter((r) => r.status !== 200);
    expect(losers).toHaveLength(5);
    for (const r of losers) expect(r.body.error.code).toBe("SEAT_TAKEN");
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM seat_holds WHERE event_id = ${e.eventId}`;
    expect(n).toBe(1);
    const status = await call("GET", `/concerts/${e.eventId}/seats?section=A1`);
    expect(status.body.held).toEqual([[1, 5]]);
    // status semua section sekaligus (tampilan stadion): [section, baris, kursi]
    const all = await call("GET", `/concerts/${e.eventId}/seats/status`);
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ sold: [], held: [["A1", 1, 5]] });
  });

  test("hold gagal sebagian = tidak ada yang ditahan (satu transaksi)", async () => {
    const e = await seatEvent();
    const a = await createCustomer();
    const b = await createCustomer();
    expect((await hold(a.token, e.eventId, [A1(1, 1)])).status).toBe(200);
    const res = await hold(b.token, e.eventId, [A1(1, 2), A1(1, 1)]);
    expect(res.status).toBe(409);
    expect(res.body.error.seats).toEqual([A1(1, 1)]);
    const mine = await call("GET", `/concerts/${e.eventId}/seats/hold`, b.token);
    expect(mine.body.seats).toEqual([]);
  });

  test("hold baru mengganti hold lama; maksimal 4 kursi; satu kategori; hold kosong = lepas", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    expect((await hold(c.token, e.eventId, [A1(2, 1), A1(2, 2)])).status).toBe(200);
    const res = await hold(c.token, e.eventId, [A1(3, 1)]);
    expect(res.body.seats).toEqual([A1(3, 1)]);
    expect(new Date(res.body.expires_at).getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect((await hold(c.token, e.eventId, [1, 2, 3, 4, 5].map((n) => A1(4, n)))).body.error.code).toBe("INVALID_QUANTITY");
    // kursi di section kategori per-section tidak ada
    expect((await hold(c.token, e.eventId, [{ section: "A2", row: 1, seat: 1 }])).status).toBe(404);
    expect((await hold(c.token, e.eventId, [])).body.seats).toEqual([]);
    expect((await call("GET", `/concerts/${e.eventId}/seats?section=A1`)).body.held).toEqual([]);
  });

  test("hold kedaluwarsa: kursi tersedia lagi dan bisa ditahan orang lain", async () => {
    const e = await seatEvent();
    const a = await createCustomer();
    const b = await createCustomer();
    await hold(a.token, e.eventId, [A1(1, 7)]);
    await sql`UPDATE seat_holds SET expires_at = now() - interval '1 second' WHERE event_id = ${e.eventId}`;
    expect((await call("GET", `/concerts/${e.eventId}/seats?section=A1`)).body.held).toEqual([]);
    expect((await call("GET", `/concerts/${e.eventId}/seats/hold`, a.token)).body.seats).toEqual([]);
    const res = await hold(b.token, e.eventId, [A1(1, 7)]);
    expect(res.status).toBe(200);
  });
});

describe("hold kursi mengikuti aturan order", () => {
  test("kategori nonaktif, di luar periode jual kategori, event tidak published / lewat tenggat, EO suspended: hold ditolak", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    const tryHold = async () => (await hold(c.token, e.eventId, [A1(5, 1)])).body.error?.code ?? "OK";
    const reset = async () => {
      await sql`UPDATE ticket_categories SET is_active = true, sales_start_at = NULL, sales_end_at = NULL WHERE id = ${e.seatCat}`;
      await sql`UPDATE events SET status = 'published', sales_start_at = NULL, sales_end_at = NULL WHERE id = ${e.eventId}`;
    };
    await reset();

    await sql`UPDATE ticket_categories SET is_active = false WHERE id = ${e.seatCat}`;
    expect(await tryHold()).toBe("CATEGORY_INACTIVE");
    await reset();
    await sql`UPDATE ticket_categories SET sales_start_at = now() + interval '1 day' WHERE id = ${e.seatCat}`;
    expect(await tryHold()).toBe("CATEGORY_NOT_ON_SALE");
    await reset();
    await sql`UPDATE ticket_categories SET sales_end_at = now() - interval '1 minute' WHERE id = ${e.seatCat}`;
    expect(await tryHold()).toBe("CATEGORY_NOT_ON_SALE");
    await reset();
    await sql`UPDATE events SET status = 'closed' WHERE id = ${e.eventId}`;
    expect(await tryHold()).toBe("SALES_CLOSED");
    await reset();
    await sql`UPDATE events SET sales_end_at = now() - interval '1 minute' WHERE id = ${e.eventId}`;
    expect(await tryHold()).toBe("SALES_ENDED");
    await reset();
    await sql`UPDATE events SET sales_start_at = now() + interval '1 day' WHERE id = ${e.eventId}`;
    expect(await tryHold()).toBe("SALES_NOT_STARTED");
    await reset();
    // EO suspended (Wavy Official tidak bisa di-suspend: event terpisah milik EO biasa)
    const [eo] = await sql<{ id: number }[]>`
      INSERT INTO organizers (name, email, password, status, email_verified_at)
      VALUES ('EO Uji', ${`eo-seat-${e.eventId}@example.com`}, 'x', 'active', now()) RETURNING id
    `;
    const e2 = await seatEvent(Number(eo.id));
    await sql`UPDATE organizers SET status = 'suspended', suspended_at = now(), suspension_reason = 'uji' WHERE id = ${eo.id}`;
    expect((await hold(c.token, e2.eventId, [A1(5, 1)])).body.error.code).toBe("ORGANIZER_SUSPENDED");

    // tidak ada hold yang tersisa dari percobaan yang ditolak; setelah semua normal hold berhasil
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM seat_holds WHERE event_id = ${e.eventId}`;
    expect(n).toBe(0);
    expect(await tryHold()).toBe("OK");
  });
});

describe("order & pelunasan kursi", () => {
  test("order kategori seat wajib kursi yang sedang ditahan; kategori section menolak kursi", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    const noSeats = await call("POST", "/orders", c.token, orderBody(e.eventId, e.seatCat, 1));
    expect(noSeats.body.error.code).toBe("SEATS_REQUIRED");
    const notHeld = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, [A1(5, 5)]));
    expect(notHeld.body.error.code).toBe("SEAT_HOLD_EXPIRED");
    const wrong = await call("POST", "/orders", c.token, seatOrder(e.eventId, Number(e.categoryId), [A1(5, 5)]));
    expect(wrong.body.error.code).toBe("NOT_SEAT_CATEGORY");
  });

  test("lunas: kursi jadi sold, tiket membawa Section/Baris/Kursi; bayar ulang & markOrderPaid ulang idempoten", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    const seats = [A1(1, 3), A1(1, 4)];
    await hold(c.token, e.eventId, seats);
    const order = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, seats));
    expect(order.status).toBe(201);
    expect(order.body.holders.map((h: { seat: Seat }) => h.seat)).toEqual(seats);
    // order berlaku selama hold kursinya (<= 10 menit), bukan 15 menit
    expect(new Date(order.body.expires_at).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 2000);

    const paid = await call("POST", `/payments/${order.body.id}/simulate`, c.token, { method: "qris" });
    expect(paid.status).toBe(200);
    expect((await call("POST", `/payments/${order.body.id}/simulate`, c.token, {})).body.error.code).toBe("ORDER_ALREADY_PAID");
    await sql.begin(async (tx) => {
      const [o] = await tx`SELECT * FROM orders WHERE id = ${order.body.id} FOR UPDATE`;
      expect(await markOrderPaid(tx, o as never, { method: "manual" })).toBe(false);
    });

    const status = await call("GET", `/concerts/${e.eventId}/seats?section=A1`);
    expect(status.body).toEqual({ section: "A1", sold: [[1, 3], [1, 4]], held: [] });
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM tickets WHERE order_id = ${order.body.id}`;
    expect(n).toBe(2);
    const tickets = await call("GET", "/tickets", c.token);
    expect(tickets.body.map((t: { seat_section: string; seat_row: number; seat_number: number }) => [t.seat_section, t.seat_row, t.seat_number]).sort()).toEqual([
      ["A1", 1, 3],
      ["A1", 1, 4],
    ]);
    const detail = await call("GET", `/orders/${order.body.id}`, c.token);
    expect(detail.body.holders.map((h: { seat_row: number; seat_number: number }) => [h.seat_row, h.seat_number])).toEqual([
      [1, 3],
      [1, 4],
    ]);
    // kursi terjual tidak bisa ditahan
    const other = await createCustomer();
    expect((await hold(other.token, e.eventId, [A1(1, 3)])).body.error.code).toBe("SEAT_TAKEN");
  });

  test("bayar setelah hold habis ditolak, kursi tidak terjual", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    await hold(c.token, e.eventId, [A1(6, 1)]);
    const order = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, [A1(6, 1)]));
    await sql`UPDATE seat_holds SET expires_at = now() - interval '1 second' WHERE order_id = ${order.body.id}`;
    const res = await call("POST", `/payments/${order.body.id}/simulate`, c.token, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SEAT_HOLD_EXPIRED");
    const [seat] = await sql<{ status: string }[]>`SELECT status FROM event_seats WHERE event_id = ${e.eventId} AND row_no = 6 AND seat_no = 1 AND section_key = 'A1'`;
    expect(seat.status).toBe("available");
    // order ikut kedaluwarsa bersama hold: bayar ditolak dengan ORDER_EXPIRED
    await sql`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = ${order.body.id}`;
    expect((await call("POST", `/payments/${order.body.id}/simulate`, c.token, {})).body.error.code).toBe("ORDER_EXPIRED");
  });

  test("batal melepas kursi; refund mengembalikan kursi terjual", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    await hold(c.token, e.eventId, [A1(7, 1)]);
    const order = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, [A1(7, 1)]));
    expect((await call("POST", `/orders/${order.body.id}/cancel`, c.token)).status).toBe(200);
    expect((await call("GET", `/concerts/${e.eventId}/seats?section=A1`)).body.held).toEqual([]);

    await hold(c.token, e.eventId, [A1(7, 2)]);
    const o2 = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, [A1(7, 2)]));
    await call("POST", `/payments/${o2.body.id}/simulate`, c.token, {});
    const refund = await call("POST", `/backstage/orders/${o2.body.id}/refund`, e.token);
    expect(refund.status).toBe(200);
    expect((await call("GET", `/concerts/${e.eventId}/seats?section=A1`)).body.sold).toEqual([]);
  });
});

describe("mapping setelah ada penjualan", () => {
  test("perubahan yang menyentuh kursi terjual/ditahan ditolak; perubahan lain tetap bisa", async () => {
    const e = await seatEvent();
    const c = await createCustomer();
    await hold(c.token, e.eventId, [A1(1, 1)]);
    const order = await call("POST", "/orders", c.token, seatOrder(e.eventId, e.seatCat, [A1(1, 1)]));
    await call("POST", `/payments/${order.body.id}/simulate`, c.token, {});

    const put = (sections: { key: string; category_id: number }[], template_key = "stadium-outdoor") =>
      call("PUT", `/backstage/events/${e.eventId}/venue`, e.token, { template_key, sections });
    // A1 dilepas / dipindah ke kategori section / ganti template / hapus venue
    for (const res of [
      await put([{ key: "A2", category_id: Number(e.categoryId) }]),
      await put([{ key: "A1", category_id: Number(e.categoryId) }]),
      await put([{ key: "A1", category_id: e.seatCat }], "arena-indoor"),
      await call("PUT", `/backstage/events/${e.eventId}/venue`, e.token, { template_key: null, sections: [] }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("SEATS_SOLD");
      expect(res.body.error.sections).toEqual(["A1"]);
    }
    // kursi & penjualan utuh
    expect((await call("GET", `/concerts/${e.eventId}/seats?section=A1`)).body.sold).toEqual([[1, 1]]);

    // menambah section seat lain boleh; kuota ikut jumlah kursi
    const ok = await put([
      { key: "A1", category_id: e.seatCat },
      { key: "A2", category_id: Number(e.categoryId) },
      { key: "A3", category_id: e.seatCat },
    ]);
    expect(ok.status).toBe(200);
    const layout = await stadiumLayout();
    const [cat] = await sql<{ quota: number }[]>`SELECT quota FROM ticket_categories WHERE id = ${e.seatCat}`;
    expect(cat.quota).toBe(sectionSeats(layout, "A1").length + sectionSeats(layout, "A3").length);

    // ganti tipe kategori setelah ada penjualan ditolak
    const mode = await call("PUT", `/backstage/ticket-categories/${e.seatCat}`, e.token, {
      name: "Kursi VIP",
      price: 750000,
      quota: 10,
      selection_mode: "section",
    });
    expect(mode.status).toBe(409);
    expect(mode.body.error.code).toBe("CATEGORY_HAS_ORDERS");
  });

  test("ganti kategori jadi seat sebelum penjualan membuat kursi dari mapping yang ada", async () => {
    const e = await seatEvent();
    const res = await call("PUT", `/backstage/ticket-categories/${e.categoryId}`, e.token, {
      name: "Reguler",
      price: 100000,
      quota: 50,
      selection_mode: "seat",
    });
    expect(res.status).toBe(200);
    const layout = await stadiumLayout();
    expect(res.body.quota).toBe(sectionSeats(layout, "A2").length);
  });
});
