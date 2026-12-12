// Ganti poster event LOKET (dari refresh-events-loket.ts) ke versi VERTIKAL (4:5) supaya kartu poster di app & web
// tidak memotong banner. LOKET hampir selalu hanya menyediakan banner landscape; poster vertikal asli dari penyelenggara
// dipakai bila ada (AKMU, Wizard of Oz, CHARS). Event lain memakai banner aslinya utuh di tengah dengan latar banner
// yang sama diblur (transformasi Cloudinary, tanpa AI). banner_url (landscape) tidak diubah.
// Sekalian: CASH CASH ANTHEM PARTY (poster hanya logo) diganti event CHARS 2027 yang punya poster vertikal asli —
// dihapus hanya bila belum punya order.
//
//   bun scripts/update-loket-posters.ts                      -> dry-run: daftar event yang posternya diganti
//   bun scripts/update-loket-posters.ts --confirm=<nama-db>  -> tulis
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { sql } from "../src/db/client";

const CDN = "https://res.cloudinary.com/pbzbhdg3/image/upload";

/** Banner landscape utuh di tengah kanvas 4:5, latar atas-bawah = banner yang sama diblur & digelapkan. */
export const verticalFromBanner = (key: string) =>
  `${CDN}/c_fill,w_800,h_1000/e_blur:1800/e_brightness:-25/l_wavy:events:loket-${key},w_800,c_scale/fl_layer_apply,g_center/f_auto,q_auto/wavy/events/loket-${key}`;

/** Poster vertikal asli dari penyelenggara (sudah diunggah ke Cloudinary). */
const REAL: Record<string, string> = {
  akmu: `${CDN}/f_auto,q_auto/wavy/events/loket-akmu-poster`,
  wizardofoz: `${CDN}/f_auto,q_auto/wavy/events/loket-wizardofoz-poster`,
  chars: `${CDN}/f_auto,q_auto/wavy/events/loket-chars-poster`,
};

// judul event (sama dengan refresh-events-loket.ts) -> key aset Cloudinary
const EVENTS: Record<string, string> = {
  "SOHYANG JAKARTA CONCERT": "sohyang",
  "AKMU ASIA TOUR 2027 [AKDONGDEUL] IN JAKARTA": "akmu",
  "KONSER PENGHORMATAN KARYA B.ANDOESKA": "andoeska",
  "Charity Art of Rumah Seni (CHARS) 2027": "chars",
  "RAWAMANGUN FESTIVAL 2026": "rawamangun",
  "NEW YEAR'S EVE CELEBRATION 2027 : TROPICAL GLOW": "tropicalglow",
  "Before Iftar - 2027": "beforeiftar",
  "The Wizard of Oz – Youth Edition": "wizardofoz",
  "Fortune Indonesia Summit 2027": "fortune",
  "BlockX Conference": "blockx",
  "Charity Run Lions Club Pekanbaru x Anak WISDOM": "charityrun",
  "Persiapan TKA SMP 2027 by Mantappu Academy": "tkasmp",
  "Sharing Session bersama Ust Koh Dennis Lim": "ruangpulang",
  "Dodola Tropical Beach Party & Tour": "dodola",
  "BAZAAR NGABUBURIT BY SMA NOSTALGIA": "smanostalgia",
};

export const loketPoster = (key: string) => REAL[key] ?? verticalFromBanner(key);

const CASH_CASH = "CASH CASH ANTHEM PARTY";
// sama dengan entri "chars" di refresh-events-loket.ts
const CHARS = {
  org: { name: "Rumah Seni BEM KM FK Unand", slug: "rumah-seni-fk-unand", about: "Komunitas seni mahasiswa FK Universitas Andalas." },
  email: "rumah-seni-fk-unand@loket-demo.wavy.invalid",
  title: "Charity Art of Rumah Seni (CHARS) 2027",
  artist: "Rumah Seni FK Unand",
  genre: "Teater musikal",
  venue: "Auditorium Universitas Andalas, Kota Padang",
  date: "2027-03-20T15:00:00+07:00",
  description:
    "<p>Teater musikal amal yang mengangkat legenda Malin Kundang; sebagian hasil penjualan tiket disalurkan untuk kegiatan sosial.</p>" +
    "<ul><li>Teater musikal kisah Malin Kundang</li><li>Pertunjukan amal oleh mahasiswa FK Unand</li></ul>" +
    "<p>Info acara mengikuti halaman resmi penyelenggara di LOKET.</p>",
  tickets: [
    { name: "LAKSANA", price: 35_000, quota: 100, benefits: "Kursi bagian depan" },
    { name: "BAHARI", price: 30_000, quota: 70, benefits: "Kursi bagian tengah" },
    { name: "OMBAK", price: 25_000, quota: 150, benefits: "Kursi bagian belakang" },
  ],
};
const TERMS = [
  { title: "Tiket", items: ["Satu QR berlaku untuk satu orang.", "Tiket tidak dapat dikembalikan kecuali acara dibatalkan."] },
  { title: "Di lokasi", items: ["Tunjukkan QR dan identitas di pintu masuk.", "Ikuti arahan panitia dan petugas keamanan."] },
];

const url = new URL(process.env.DATABASE_URL!);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
const confirmArg = process.argv.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);

async function main() {
  console.log(`Target : ${url.hostname} / database "${dbName}"`);
  const rows = await sql<{ id: number; title: string; poster_url: string }[]>`
    SELECT e.id, e.title, e.poster_url
    FROM events e JOIN organizers o ON o.id = e.organizer_id
    WHERE o.email LIKE '%@loket-demo.wavy.invalid' AND e.title IN ${sql(Object.keys(EVENTS))}
    ORDER BY e.id
  `;
  const plan = rows.map((r) => ({ ...r, next: loketPoster(EVENTS[r.title]) })).filter((r) => r.poster_url !== r.next);
  console.log(`\nPoster diganti ke vertikal: ${plan.length} dari ${rows.length} event LOKET`);
  for (const p of plan) console.log(`  - #${p.id} ${p.title} — ${REAL[EVENTS[p.title]] ? "poster asli" : "dari banner"}`);
  if (rows.length === 0) console.log("  (belum ada event LOKET; jalankan scripts/refresh-events-loket.ts dulu)");

  const [cash] = await sql<{ id: number; artist_id: number; orders: number }[]>`
    SELECT e.id, e.artist_id, (SELECT COUNT(*) FROM orders o WHERE o.event_id = e.id)::int AS orders
    FROM events e JOIN organizers o ON o.id = e.organizer_id
    WHERE o.email LIKE '%@loket-demo.wavy.invalid' AND e.title = ${CASH_CASH}
  `;
  const [charsExists] = await sql`SELECT 1 FROM events WHERE title = ${CHARS.title}`;
  const removeCash = cash && cash.orders === 0;
  console.log(`\nCASH CASH ANTHEM PARTY: ${!cash ? "tidak ada" : removeCash ? "dihapus (0 order)" : `TIDAK dihapus (${cash.orders} order)`}`);
  console.log(`CHARS 2027: ${charsExists ? "sudah ada, dilewati" : "ditambah (poster vertikal asli)"}`);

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
    for (const p of plan) await tx`UPDATE events SET poster_url = ${p.next}, updated_at = now() WHERE id = ${p.id}`;
    if (removeCash) {
      await tx`DELETE FROM events WHERE id = ${cash.id}`;
      await tx`
        DELETE FROM artists a WHERE a.id = ${cash.artist_id}
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.artist_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM event_lineup l WHERE l.artist_id = a.id)
      `;
    }
    if (!charsExists) {
      let [org] = await tx<{ id: number }[]>`SELECT id FROM organizers WHERE email = ${CHARS.email}`;
      if (!org) {
        const pw = randomBytes(9).toString("base64url");
        [org] = await tx<{ id: number }[]>`
          INSERT INTO organizers (name, email, password, status, email_verified_at, reviewed_at, slug, avatar_url, about)
          VALUES (${CHARS.org.name}, ${CHARS.email}, ${bcrypt.hashSync(pw, 10)}, 'active', now(), now(), ${CHARS.org.slug},
                  ${`${CDN}/wavy/organizers/loket-rumah-seni`}, ${CHARS.org.about})
          RETURNING id
        `;
        credentials.push({ email: CHARS.email, password: pw });
      }
      const [artist] = await tx<{ id: number }[]>`
        INSERT INTO artists (organizer_id, name, genre) VALUES (${org.id}, ${CHARS.artist}, ${CHARS.genre}) RETURNING id
      `;
      const [ev] = await tx<{ id: number }[]>`
        INSERT INTO events (organizer_id, artist_id, title, category, event_type, venue, date, poster_url, banner_url,
                            description, terms, status)
        VALUES (${org.id}, ${artist.id}, ${CHARS.title}, 'Seni & Budaya', 'pertunjukan', ${CHARS.venue}, ${new Date(CHARS.date)},
                ${loketPoster("chars")}, ${`${CDN}/wavy/events/loket-chars`}, ${CHARS.description}, ${tx.json(TERMS)}, 'published')
        RETURNING id
      `;
      for (const t of CHARS.tickets)
        await tx`
          INSERT INTO ticket_categories (event_id, name, price, quota, benefits)
          VALUES (${ev.id}, ${t.name}, ${t.price}, ${t.quota}, ${t.benefits})
        `;
    }
  });
  console.log(`\nSelesai: ${plan.length} poster diganti${removeCash ? ", CASH CASH dihapus" : ""}${charsExists ? "" : ", CHARS 2027 ditambah"}.`);
  for (const c of credentials) console.log(`Akun EO baru (simpan sendiri): ${c.email}  ${c.password}`);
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
