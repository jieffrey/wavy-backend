import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { call, createAdmin, createEventWithCategory } from "./helpers";

// Venue opsional: event tanpa template venue tetap bisa dibeli lewat tampilan daftar (checkout biasa).
// Web memakai `venue_template` di detail konser untuk memilih tujuan "Beli Tiket", dan GET /venue
// untuk event tanpa venue harus 200 (template null), bukan 404. 404 hanya untuk event yang tidak ada.

describe("event tanpa venue", () => {
  test("detail konser: venue_template null; GET /venue 200 dengan template null, tanpa section, kategori tetap dikirim", async () => {
    const { eventId, categoryId } = await createEventWithCategory({ quota: 5 });

    const detail = await call("GET", `/concerts/${eventId}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toHaveProperty("venue_template", null);

    const venue = await call("GET", `/concerts/${eventId}/venue`);
    expect(venue.status).toBe(200);
    expect(venue.body.template).toBeNull();
    expect(venue.body.sections).toEqual([]);
    expect(venue.body.sales_status).toBe(detail.body.sales_status);
    expect(venue.body.categories).toHaveLength(1);
    expect(venue.body.categories[0]).toMatchObject({ id: Number(categoryId), remaining: 5, selection_mode: "section" });
  });

  test("setelah template dipasang detail menyebut template-nya; dihapus lagi -> kembali null", async () => {
    const { eventId, categoryId } = await createEventWithCategory();
    const token = signBackstage("admin", (await createAdmin()).id);
    const put = (body: unknown) => call("PUT", `/backstage/events/${eventId}/venue`, token, body);

    expect((await put({ template_key: "arena-indoor", sections: [] })).status).toBe(200);
    expect((await call("GET", `/concerts/${eventId}`)).body.venue_template).toBe("arena-indoor");
    expect((await call("GET", `/concerts/${eventId}/venue`)).body.template).not.toBeNull();

    expect((await put({ template_key: null, sections: [] })).status).toBe(200);
    expect((await call("GET", `/concerts/${eventId}`)).body.venue_template).toBeNull();
    const venue = await call("GET", `/concerts/${eventId}/venue`);
    expect(venue.status).toBe(200);
    expect(venue.body.template).toBeNull();
    expect(venue.body.categories.map((c: { id: number }) => c.id)).toEqual([Number(categoryId)]);
  });

  test("404 hanya untuk event yang tidak ada / tidak tampil publik", async () => {
    for (const id of ["999999999", "abc", "0"]) {
      expect((await call("GET", `/concerts/${id}/venue`)).status).toBe(404);
    }
    const draft = await createEventWithCategory({ status: "draft" });
    expect((await call("GET", `/concerts/${draft.eventId}`)).status).toBe(404);
    expect((await call("GET", `/concerts/${draft.eventId}/venue`)).status).toBe(404);
  });
});
