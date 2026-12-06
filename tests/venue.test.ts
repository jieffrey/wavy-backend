import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { sectionKeys, venueLayoutSchema } from "../src/modules/venue/venue.layout";
import { call, createAdmin, createEventWithCategory, insertPendingOrder, createCustomer, sql } from "./helpers";

// Venue 3D: template layout sebagai data, mapping section -> kategori milik event yang sama.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const admin = async () => signBackstage("admin", (await createAdmin()).id);

async function eventWithTwoCategories() {
  const ev = await createEventWithCategory({ quota: 10 });
  const [vip] = await sql<{ id: number }[]>`
    INSERT INTO ticket_categories (event_id, name, price, quota) VALUES (${ev.eventId}, 'VIP', 500000, 4) RETURNING id
  `;
  return { ...ev, vipId: Number(vip.id), token: await admin() };
}

const put = (token: string, eventId: number, body: unknown) => call("PUT", `/backstage/events/${eventId}/venue`, token, body);

describe("template venue", () => {
  test("migration mengisi Stadion Outdoor & Arena Indoor; layout valid dan key section unik", async () => {
    const res = await call("GET", "/backstage/venue-templates", await admin());
    expect(res.status).toBe(200);
    expect(res.body.map((t: { key: string }) => t.key).sort()).toEqual(["arena-indoor", "stadium-outdoor"]);
    for (const t of res.body) {
      expect(venueLayoutSchema.safeParse(t.layout).success).toBe(true);
      expect(t.layout.tiers.length).toBe(2); // 2 tingkat tribun
      const keys = sectionKeys(t.layout);
      expect(new Set(keys).size).toBe(keys.length);
    }
    const stadium = res.body.find((t: { key: string }) => t.key === "stadium-outdoor");
    expect(sectionKeys(stadium.layout)).toContain("A1");
    expect(sectionKeys(stadium.layout)).toContain("B24");
    expect(sectionKeys(stadium.layout)).toContain("VIP-1");
  });

  test("tanpa sesi backstage ditolak", async () => {
    expect((await call("GET", "/backstage/venue-templates")).status).toBe(401);
  });
});

describe("mapping section -> kategori", () => {
  test("simpan mapping lalu endpoint publik mengirim layout + mapping + sisa kuota asli", async () => {
    const { eventId, categoryId, vipId, token } = await eventWithTwoCategories();
    const res = await put(token, eventId, {
      template_key: "stadium-outdoor",
      sections: [
        { key: "VIP-1", category_id: vipId },
        { key: "A1", category_id: categoryId },
        { key: "A2", category_id: categoryId },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.sections).toHaveLength(3);

    // order pending mengurangi sisa kuota yang dikirim ke peta
    const cust = await createCustomer();
    await insertPendingOrder(cust.id, eventId, vipId, 3, 15);

    const pub = await call("GET", `/concerts/${eventId}/venue`);
    expect(pub.status).toBe(200);
    expect(pub.body.template.key).toBe("stadium-outdoor");
    expect(pub.body.template.layout.kind).toBe("stadium");
    expect(pub.body.sections).toEqual([
      { key: "A1", category_id: categoryId },
      { key: "A2", category_id: categoryId },
      { key: "VIP-1", category_id: vipId },
    ]);
    const vip = pub.body.categories.find((c: { id: number }) => c.id === vipId);
    expect(vip).toMatchObject({ name: "VIP", quota: 4, remaining: 1, sales_status: "open" });

    const back = await call("GET", `/backstage/events/${eventId}/venue`, token);
    expect(back.body.template_key).toBe("stadium-outdoor");
    expect(back.body.sections).toHaveLength(3);
  });

  test("kategori milik event lain ditolak (service) dan FK komposit menolak langsung di DB", async () => {
    const a = await eventWithTwoCategories();
    const b = await createEventWithCategory();
    const res = await put(a.token, a.eventId, { template_key: "arena-indoor", sections: [{ key: "A1", category_id: b.categoryId }] });
    expect(res.status).toBe(400);
    expect(res.body.error.field).toBe("sections");
    // query postgres-js = thenable, bukan Promise: tangkap error-nya langsung (pola sama dengan schema.test.ts)
    let fkError = "";
    try {
      await sql`INSERT INTO event_venue_sections (event_id, section_key, ticket_category_id) VALUES (${a.eventId}, 'A1', ${b.categoryId})`;
    } catch (e) {
      fkError = (e as Error).message;
    }
    expect(fkError).toContain("event_venue_sections_category_fkey");
  });

  test("key section harus ada di template, tidak boleh dobel; template null tanpa section; template tak dikenal ditolak", async () => {
    const { eventId, categoryId, token } = await eventWithTwoCategories();
    // arena hanya punya A1..A14
    const r1 = await put(token, eventId, { template_key: "arena-indoor", sections: [{ key: "A20", category_id: categoryId }] });
    expect(r1.status).toBe(400);
    const r2 = await put(token, eventId, {
      template_key: "arena-indoor",
      sections: [{ key: "A1", category_id: categoryId }, { key: "A1", category_id: categoryId }],
    });
    expect(r2.status).toBe(400);
    const r3 = await put(token, eventId, { template_key: null, sections: [{ key: "A1", category_id: categoryId }] });
    expect(r3.status).toBe(400);
    const r4 = await put(token, eventId, { template_key: "tidak-ada", sections: [] });
    expect(r4.status).toBe(400);
    expect(r4.body.error.field).toBe("template_key");
    // tidak ada yang tersimpan
    expect((await sql`SELECT 1 FROM event_venue_sections WHERE event_id = ${eventId}`).length).toBe(0);
  });

  test("ganti template mengganti seluruh mapping; template null menghapus venue (publik: template null)", async () => {
    const { eventId, categoryId, token } = await eventWithTwoCategories();
    await put(token, eventId, { template_key: "stadium-outdoor", sections: [{ key: "B24", category_id: categoryId }] });
    const r = await put(token, eventId, { template_key: "arena-indoor", sections: [{ key: "A3", category_id: categoryId }] });
    expect(r.body.sections).toEqual([{ key: "A3", category_id: categoryId }]);
    await put(token, eventId, { template_key: null, sections: [] });
    const pub = await call("GET", `/concerts/${eventId}/venue`);
    expect(pub.status).toBe(200);
    expect(pub.body.template).toBeNull();
    expect(pub.body.sections).toEqual([]);
    expect(pub.body.categories.length).toBeGreaterThan(0); // tampilan daftar tetap punya data
  });

  test("kategori nonaktif tidak dikirim ke publik, section-nya jadi belum dipetakan", async () => {
    const { eventId, categoryId, vipId, token } = await eventWithTwoCategories();
    await put(token, eventId, {
      template_key: "arena-indoor",
      sections: [{ key: "VIP-1", category_id: vipId }, { key: "A1", category_id: categoryId }],
    });
    await sql`UPDATE ticket_categories SET is_active = false WHERE id = ${vipId}`;
    const pub = await call("GET", `/concerts/${eventId}/venue`);
    expect(pub.body.sections).toEqual([{ key: "A1", category_id: categoryId }]);
    expect(pub.body.categories.map((c: { id: number }) => c.id)).not.toContain(vipId);
  });

  test("hapus kategori -> mapping section-nya ikut terhapus (cascade)", async () => {
    const { eventId, vipId, token } = await eventWithTwoCategories();
    await put(token, eventId, { template_key: "arena-indoor", sections: [{ key: "VIP-2", category_id: vipId }] });
    await sql`DELETE FROM ticket_categories WHERE id = ${vipId}`;
    expect((await sql`SELECT 1 FROM event_venue_sections WHERE event_id = ${eventId}`).length).toBe(0);
  });

  test("EO lain tidak bisa membaca/mengubah venue event ini (403 NOT_OWNER); draft tidak tampil publik", async () => {
    const { eventId, categoryId, token } = await eventWithTwoCategories();
    const [o] = await sql<{ id: number }[]>`
      INSERT INTO organizers (name, email, password, status, email_verified_at)
      VALUES (${`EO ${uniq()}`}, ${`eo-${uniq()}@test.local`}, 'x', 'active', now()) RETURNING id
    `;
    const eo = signBackstage("organizer", o.id);
    expect((await call("GET", `/backstage/events/${eventId}/venue`, eo)).body.error.code).toBe("NOT_OWNER");
    const w = await put(eo, eventId, { template_key: "arena-indoor", sections: [{ key: "A1", category_id: categoryId }] });
    expect(w.status).toBe(403);

    await put(token, eventId, { template_key: "arena-indoor", sections: [] });
    await sql`UPDATE events SET status = 'draft' WHERE id = ${eventId}`;
    expect((await call("GET", `/concerts/${eventId}/venue`)).status).toBe(404);
  });
});
