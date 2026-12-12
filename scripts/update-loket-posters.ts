// Rapikan poster event LOKET (dari refresh-events-loket.ts) supaya kartu poster di app & web tidak memotong banner:
//   1. poster tiap event LOKET diganti ke versi vertikal 4:5 (scripts/loket-posters.ts): poster asli dari galeri
//      LOKET bila ada, selain itu banner utuh di atas latar blur. events.poster_vertical = true hanya untuk poster asli;
//      carousel home memakai event berposter asli saja (homepage.service.ts).
//   2. event berposter vertikal asli yang belum ada ditambah — data sama dengan refresh-events-loket.ts: konser dari
//      Instagram promotor/LOKET (BIGBANG, Westlife, EXO-KASE, TOTO) dan event LOKET (CHARS, Prosthetic Arts,
//      Explore Batukaras, Lost in Garut). Poster SOHYANG & AKMU diganti poster resmi dari Instagram.
//   3. CASH CASH ANTHEM PARTY (poster hanya logo) dihapus, hanya bila belum punya order.
// banner_url (landscape) tidak diubah. Bisa dijalankan ulang; semua dalam satu transaksi.
//
//   bun scripts/update-loket-posters.ts                      -> dry-run: daftar perubahan
//   bun scripts/update-loket-posters.ts --confirm=<nama-db>  -> tulis
//
// Syarat: migration sampai 021 (poster_vertical) sudah jalan (scripts/migrate.ts).
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { sql } from "../src/db/client";
import { hasRealPoster, loketPoster } from "./loket-posters";
import { EVENTS, TERMS, bannerOf, descriptionOf, logoOf } from "./refresh-events-loket";

const CASH_CASH = "CASH CASH ANTHEM PARTY";
const emailOf = (slug: string) => `${slug}@loket-demo.wavy.invalid`;

const url = new URL(process.env.DATABASE_URL!);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
const confirmArg = process.argv.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);

async function main() {
  console.log(`Target : ${url.hostname} / database "${dbName}"`);
  const [mig] = await sql<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '021') AS ok`;
  if (!mig.ok) throw new Error("skema belum terbaru (butuh migration 021 poster_vertical); jalankan scripts/migrate.ts dulu");

  const keyOf = new Map(EVENTS.map((e) => [e.title, e.key]));
  const rows = await sql<{ id: number; title: string; poster_url: string; poster_vertical: boolean }[]>`
    SELECT e.id, e.title, e.poster_url, e.poster_vertical
    FROM events e JOIN organizers o ON o.id = e.organizer_id
    WHERE o.email LIKE '%@loket-demo.wavy.invalid' AND e.title IN ${sql([...keyOf.keys()])}
    ORDER BY e.id
  `;
  const plan = rows
    .map((r) => {
      const key = keyOf.get(r.title)!;
      return { ...r, next: loketPoster(key), vertical: hasRealPoster(key) };
    })
    .filter((r) => r.poster_url !== r.next || r.poster_vertical !== r.vertical);
  console.log(`\nPoster diperbarui: ${plan.length} dari ${rows.length} event LOKET`);
  for (const p of plan) console.log(`  - #${p.id} ${p.title} — ${p.vertical ? "poster vertikal asli" : "dari banner"}`);

  const existing = new Set(rows.map((r) => r.title));
  const missing = EVENTS.filter((e) => hasRealPoster(e.key) && !existing.has(e.title));
  console.log(`\nEvent berposter vertikal asli yang ditambah: ${missing.length}`);
  for (const e of missing) console.log(`  - [${e.type}/${e.category}] ${e.title} — ${e.org.name}, ${e.venue}`);

  const [cash] = await sql<{ id: number; artist_id: number; orders: number }[]>`
    SELECT e.id, e.artist_id, (SELECT COUNT(*) FROM orders o WHERE o.event_id = e.id)::int AS orders
    FROM events e JOIN organizers o ON o.id = e.organizer_id
    WHERE o.email LIKE '%@loket-demo.wavy.invalid' AND e.title = ${CASH_CASH}
  `;
  const removeCash = cash && cash.orders === 0;
  console.log(`\nCASH CASH ANTHEM PARTY: ${!cash ? "tidak ada" : removeCash ? "dihapus (0 order)" : `TIDAK dihapus (${cash.orders} order)`}`);

  if (confirmArg === undefined) {
    console.log(`\nDry-run, tidak ada yang ditulis. Jalankan ulang dengan --confirm=${dbName}.`);
    return;
  }
  if (confirmArg !== dbName) {
    console.error(`\n--confirm="${confirmArg}" tidak sama dengan nama database "${dbName}". Dibatalkan.`);
    process.exitCode = 2;
    return;
  }

  const credentials: { email: string; password: string }[] = [];
  await sql.begin(async (tx) => {
    for (const p of plan)
      await tx`UPDATE events SET poster_url = ${p.next}, poster_vertical = ${p.vertical}, updated_at = now() WHERE id = ${p.id}`;

    if (removeCash) {
      await tx`DELETE FROM events WHERE id = ${cash.id}`;
      await tx`
        DELETE FROM artists a WHERE a.id = ${cash.artist_id}
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.artist_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM event_lineup l WHERE l.artist_id = a.id)
      `;
    }

    for (const e of missing) {
      const email = emailOf(e.org.slug);
      let [org] = await tx<{ id: number }[]>`SELECT id FROM organizers WHERE email = ${email}`;
      if (!org) {
        const pw = randomBytes(9).toString("base64url");
        [org] = await tx<{ id: number }[]>`
          INSERT INTO organizers (name, email, password, status, email_verified_at, reviewed_at, slug, avatar_url, about)
          VALUES (${e.org.name}, ${email}, ${bcrypt.hashSync(pw, 10)}, 'active', now(), now(), ${e.org.slug},
                  ${logoOf(e.org)}, ${e.org.about})
          RETURNING id
        `;
        credentials.push({ email, password: pw });
      }
      const [known] = await tx<{ id: number }[]>`SELECT id FROM artists WHERE organizer_id = ${org.id} AND name = ${e.artist} LIMIT 1`;
      const artist =
        known ??
        (await tx<{ id: number }[]>`INSERT INTO artists (organizer_id, name, genre) VALUES (${org.id}, ${e.artist}, ${e.genre}) RETURNING id`)[0];
      const [ev] = await tx<{ id: number }[]>`
        INSERT INTO events (organizer_id, artist_id, title, category, event_type, venue, date, poster_url, poster_vertical,
                            banner_url, description, terms, status)
        VALUES (${org.id}, ${artist.id}, ${e.title}, ${e.category}, ${e.type}, ${e.venue}, ${new Date(e.date)},
                ${loketPoster(e.key)}, true, ${bannerOf(e)}, ${descriptionOf(e)}, ${tx.json(TERMS)}, 'published')
        RETURNING id
      `;
      for (const t of e.tickets)
        await tx`
          INSERT INTO ticket_categories (event_id, name, price, quota, benefits)
          VALUES (${ev.id}, ${t.name}, ${t.price}, ${t.quota}, ${t.benefits ?? ""})
        `;
    }
  });
  console.log(`\nSelesai: ${plan.length} poster diperbarui, ${missing.length} event ditambah${removeCash ? ", CASH CASH dihapus" : ""}.`);
  for (const c of credentials) console.log(`Akun EO baru (simpan sendiri, tidak dicetak ulang): ${c.email}  ${c.password}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    console.error("update-loket-posters gagal (tidak ada yang ditulis):", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
