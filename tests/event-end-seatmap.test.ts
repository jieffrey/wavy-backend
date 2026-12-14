import { describe, expect, test } from "bun:test";
import { call, createEventWithCategory, sql } from "./helpers";

const errorOf = (code: string) => ({ error: expect.objectContaining({ code, message: expect.any(String) }) });
const at = (days: number, hours = 0) => new Date(Date.now() + days * 86_400_000 + hours * 3_600_000).toISOString();

const eventBody = (extra: Record<string, unknown> = {}) => ({
  title: "Konser Baru",
  artist_id: 0,
  category: "pop",
  venue: "Venue",
  date: at(30),
  poster_url: "",
  description: "",
  ...extra,
});

describe("end_date event", () => {
  test("disimpan saat create, dipertahankan kalau tidak dikirim, null menghapus", async () => {
    const { admin, artistId } = await createEventWithCategory();
    const date = at(30);
    const end = at(30, 3);
    const created = await call("POST", "/admin/events", admin.token, eventBody({ artist_id: artistId, date, end_date: end }));
    expect(created.status).toBe(201);
    expect(new Date(created.body.end_date).toISOString()).toBe(end);
    const id = created.body.id;

    const kept = await call("PUT", `/admin/events/${id}`, admin.token, eventBody({ artist_id: artistId, date, title: "Ganti" }));
    expect(kept.status).toBe(200);
    expect(new Date(kept.body.end_date).toISOString()).toBe(end);

    const cleared = await call("PUT", `/admin/events/${id}`, admin.token, eventBody({ artist_id: artistId, date, end_date: null }));
    expect(cleared.body.end_date).toBeNull();
  });

  test("end_date tidak setelah jam mulai -> 400, termasuk saat jam mulai dipindah", async () => {
    const { admin, artistId } = await createEventWithCategory();
    const date = at(30);
    const same = await call("POST", "/admin/events", admin.token, eventBody({ artist_id: artistId, date, end_date: date }));
    expect(same.status).toBe(400);
    expect(same.body).toEqual(errorOf("VALIDATION_ERROR"));

    const created = await call("POST", "/admin/events", admin.token, eventBody({ artist_id: artistId, date, end_date: at(30, 2) }));
    // end_date lama dipertahankan, tapi jam mulai baru melewatinya
    const moved = await call("PUT", `/admin/events/${created.body.id}`, admin.token, eventBody({ artist_id: artistId, date: at(30, 5) }));
    expect(moved.status).toBe(400);
    expect(moved.body).toEqual(errorOf("VALIDATION_ERROR"));
  });
});

describe("PUT /events/:id/seatmap", () => {
  test("menyimpan gambar denah, tampil di detail admin & publik; images kosong menghapus", async () => {
    const { admin, eventId } = await createEventWithCategory();
    const images = ["https://img.test/denah.jpg", "https://img.test/harga.jpg"];
    const res = await call("PUT", `/admin/events/${eventId}/seatmap`, admin.token, { name: "Denah GBK", images });
    expect(res.status).toBe(200);
    expect(res.body.seatmap).toEqual({ name: "Denah GBK", images });

    const detail = await call("GET", `/admin/events/${eventId}`, admin.token);
    expect(detail.body.seatmap).toEqual({ name: "Denah GBK", images });

    await sql`UPDATE events SET status = 'published' WHERE id = ${eventId}`;
    const pub = await call("GET", `/concerts/${eventId}`);
    expect(pub.body.seatmap).toEqual({ name: "Denah GBK", images });

    const cleared = await call("PUT", `/admin/events/${eventId}/seatmap`, admin.token, { images: [] });
    expect(cleared.body.seatmap).toBeNull();
    const [{ seatmap }] = await sql<{ seatmap: string }[]>`SELECT seatmap FROM events WHERE id = ${eventId}`;
    expect(seatmap).toBe("");
  });

  test("URL bukan http(s) -> 400", async () => {
    const { admin, eventId } = await createEventWithCategory();
    const res = await call("PUT", `/admin/events/${eventId}/seatmap`, admin.token, { images: ["javascript:alert(1)"] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(errorOf("VALIDATION_ERROR"));
  });
});
