import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import { call, createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, sql } from "./helpers";

// Pengaturan Akun EO (profil publik), Tier Saya, dan profil publik /organizers/:key.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function createOrganizer(name = `EO ${uniq()}`) {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES (${name}, ${`eo-${uniq()}@test.local`}, 'x', 'active', now()) RETURNING id
  `;
  return { id: Number(o.id), token: signBackstage("organizer", o.id) };
}

async function eventFor(organizerId: number, title: string, daysFromNow: number, status = "published") {
  const ev = await createEventWithCategory({ organizerId, status });
  await sql`UPDATE events SET title = ${title}, date = now() + make_interval(days => ${daysFromNow}) WHERE id = ${ev.eventId}`;
  return ev;
}

const profileBody = (extra: Record<string, unknown> = {}) => ({
  name: "Gelombang Kreatif",
  whatsapp: "081234567890",
  address: "Jl. Kaliurang KM 5, Yogyakarta",
  about: "Penyelenggara konser indie.",
  featured_event_id: null,
  twitter: "@gelombang",
  instagram: "@gelombang.kreatif",
  facebook_url: "https://facebook.com/gelombang",
  ...extra,
});

describe("Pengaturan Akun EO", () => {
  test("simpan profil, gambar, dan featured event milik sendiri", async () => {
    const eo = await createOrganizer();
    const { eventId } = await eventFor(eo.id, "Konser A", 10);

    const saved = await call("PUT", "/backstage/profile", eo.token, profileBody({ featured_event_id: eventId }));
    expect(saved.status).toBe(200);
    expect(saved.body.twitter).toBe("gelombang"); // tanpa @
    expect(saved.body.instagram).toBe("gelombang.kreatif");
    expect(saved.body.featured_event_id).toBe(eventId);
    expect(saved.body.email_verified).toBe(true);
    expect(saved.body.events.map((e: { id: number }) => Number(e.id))).toContain(eventId);

    const img = await call("PATCH", "/backstage/profile/images", eo.token, { avatar_url: "https://res.cloudinary.com/x/a.png" });
    expect(img.status).toBe(200);
    expect(img.body.avatar_url).toBe("https://res.cloudinary.com/x/a.png");
    expect(img.body.banner_url).toBe("");

    const again = await call("GET", "/backstage/profile", eo.token);
    expect(again.body.address).toBe("Jl. Kaliurang KM 5, Yogyakarta");
    expect(again.body.avatar_url).toBe("https://res.cloudinary.com/x/a.png");

    // nama di /backstage/me ikut berubah (satu sumber data)
    const me = await call("GET", "/backstage/me", eo.token);
    expect(me.body.name).toBe("Gelombang Kreatif");
  });

  test("featured event milik EO lain atau draft ditolak; validasi field", async () => {
    const eo = await createOrganizer();
    const other = await createOrganizer();
    const { eventId } = await eventFor(other.id, "Punya EO lain", 10);
    const r1 = await call("PUT", "/backstage/profile", eo.token, profileBody({ featured_event_id: eventId }));
    expect(r1.status).toBe(400);
    expect(r1.body.error.field).toBe("featured_event_id");
    const draft = await eventFor(eo.id, "Draft", 10, "draft");
    expect((await call("PUT", "/backstage/profile", eo.token, profileBody({ featured_event_id: draft.eventId }))).status).toBe(400);
    expect((await call("PUT", "/backstage/profile", eo.token, profileBody({ facebook_url: "https://evil.com/x" }))).status).toBe(400);
    expect((await call("PUT", "/backstage/profile", eo.token, profileBody({ about: "x".repeat(1001) }))).status).toBe(400);
    expect((await call("PATCH", "/backstage/profile/images", eo.token, { banner_url: "http://insecure/x.png" })).status).toBe(400);
  });

  test("tautan singkat hanya bisa diganti sekali dan harus unik", async () => {
    const a = await createOrganizer();
    const b = await createOrganizer();
    const slug = `eo-${Math.random().toString(36).slice(2, 8)}`;
    const r = await call("PUT", "/backstage/profile/slug", a.token, { slug });
    expect(r.status).toBe(200);
    expect(r.body.slug).toBe(slug);
    expect(r.body.slug_locked).toBe(true);
    const again = await call("PUT", "/backstage/profile/slug", a.token, { slug: `${slug}-2` });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("SLUG_LOCKED");
    const taken = await call("PUT", "/backstage/profile/slug", b.token, { slug });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("SLUG_TAKEN");
    expect((await call("PUT", "/backstage/profile/slug", b.token, { slug: "12345" })).status).toBe(400); // tanpa huruf
  });

  test("admin tidak punya profil EO", async () => {
    const admin = await createAdmin();
    const adminToken = signBackstage("admin", admin.id);
    expect((await call("GET", "/backstage/profile", adminToken)).status).toBe(403);
    expect((await call("GET", "/backstage/tier", adminToken)).status).toBe(403);
    expect((await call("GET", "/backstage/profile")).status).toBe(401);
  });
});

describe("Tier Saya", () => {
  test("EO baru = Business dengan progres 0; statistik dari order lunas & event selesai", async () => {
    const eo = await createOrganizer();
    const empty = await call("GET", "/backstage/tier", eo.token);
    expect(empty.status).toBe(200);
    expect(empty.body.tier).toBe("business");
    expect(empty.body.fee_percent).toBe(3.5);
    expect(empty.body.next.tier).toBe("pro");
    expect(empty.body.next.overall).toBe(0);
    expect(empty.body.tiers.map((t: { fee_percent: number }) => t.fee_percent)).toEqual([3.5, 2.5, 1.2]);

    const { eventId, categoryId } = await eventFor(eo.id, "Lunas", 5);
    const cust = await createCustomer();
    const orderId = await insertPendingOrder(cust.id, eventId, categoryId, 2, 15);
    await sql`UPDATE orders SET status = 'paid', paid_at = now() WHERE id = ${orderId}`;
    await sql`UPDATE events SET date = now() - interval '1 minute' WHERE id = ${eventId}`; // sudah selesai (tahun ini)

    const t = await call("GET", "/backstage/tier", eo.token);
    expect(t.body.stats).toEqual({ gmv: 200000, events: 1, tickets: 2 });
    expect(t.body.next.progress.events).toBeCloseTo(0.1);
    expect(t.body.next.overall).toBeCloseTo(0.1); // metrik terdekat
    expect(t.body.next.remaining.events).toBe(9);
  });

  test("cukup satu target untuk naik tier", async () => {
    const eo = await createOrganizer();
    for (let i = 0; i < 10; i++) await eventFor(eo.id, `Selesai ${i}`, 0);
    await sql`UPDATE events SET date = now() - interval '1 minute' WHERE organizer_id = ${eo.id}`;
    const t = await call("GET", "/backstage/tier", eo.token);
    expect(t.body.tier).toBe("pro");
    expect(t.body.fee_percent).toBe(2.5);
    expect(t.body.next.tier).toBe("elite");
  });
});

describe("Profil publik EO", () => {
  test("dibuka lewat slug atau id; tab aktif/lalu, urutan, dan pagination", async () => {
    const eo = await createOrganizer("Profil Publik");
    await sql`UPDATE organizers SET slug = ${`profil-${eo.id}`}, about = 'Tentang', avatar_url = 'https://x/a.png' WHERE id = ${eo.id}`;
    await eventFor(eo.id, "Bravo", 20);
    await eventFor(eo.id, "alpha", 40);
    await eventFor(eo.id, "Charlie", 10);
    await eventFor(eo.id, "Lalu", -5);
    await eventFor(eo.id, "Draft rahasia", 15, "draft");

    const p = await call("GET", `/organizers/profil-${eo.id}`);
    expect(p.status).toBe(200);
    expect(p.body.name).toBe("Profil Publik");
    expect(p.body.counts).toEqual({ active: 3, past: 1 });
    expect((await call("GET", `/organizers/${eo.id}`)).body.slug).toBe(`profil-${eo.id}`);

    const titles = async (q: string) =>
      (await call("GET", `/organizers/profil-${eo.id}/events?${q}`)).body.items.map((e: { title: string }) => e.title);
    expect(await titles("tab=active&sort=start_asc")).toEqual(["Charlie", "Bravo", "alpha"]);
    expect(await titles("tab=active&sort=start_desc")).toEqual(["alpha", "Bravo", "Charlie"]);
    expect(await titles("tab=active&sort=name_asc")).toEqual(["alpha", "Bravo", "Charlie"]);
    expect(await titles("tab=active&sort=name_desc")).toEqual(["Charlie", "Bravo", "alpha"]);
    expect(await titles("tab=past")).toEqual(["Lalu"]);

    const page2 = await call("GET", `/organizers/profil-${eo.id}/events?tab=active&sort=name_asc&limit=2&page=2`);
    expect(page2.body.total).toBe(3);
    expect(page2.body.items.map((e: { title: string }) => e.title)).toEqual(["Charlie"]);
    expect(page2.body.items[0].sales_status).toBeDefined();
  });

  test("EO tidak aktif / tidak ada -> 404; query salah -> 400", async () => {
    const eo = await createOrganizer();
    await sql`UPDATE organizers SET status = 'suspended', suspended_at = now(), suspension_reason = 'uji' WHERE id = ${eo.id}`;
    expect((await call("GET", `/organizers/${eo.id}`)).status).toBe(404);
    expect((await call("GET", "/organizers/tidak-ada-sama-sekali")).status).toBe(404);
    const ok = await createOrganizer();
    expect((await call("GET", `/organizers/${ok.id}/events?sort=bogus`)).status).toBe(400);
  });

  test("daftar /concerts menyertakan slug & foto EO", async () => {
    const eo = await createOrganizer();
    await sql`UPDATE organizers SET slug = ${`list-${eo.id}`}, avatar_url = 'https://x/av.png' WHERE id = ${eo.id}`;
    const { eventId } = await eventFor(eo.id, "Di daftar", 12);
    const list = await call("GET", "/concerts");
    const row = list.body.find((c: { id: number }) => Number(c.id) === eventId);
    expect(row.organizer_slug).toBe(`list-${eo.id}`);
    expect(row.organizer_avatar).toBe("https://x/av.png");
  });
});
