// Ganti poster event LOKET (dari refresh-events-loket.ts) ke versi VERTIKAL (4:5) supaya kartu poster di app & web
// tidak memotong banner. LOKET hanya menyediakan banner landscape; poster vertikal asli hanya ada untuk sebagian event
// (Wizard of Oz). Event lain memakai banner aslinya utuh di tengah dengan latar banner yang sama diblur (transformasi
// Cloudinary, tanpa AI). banner_url (landscape) tidak diubah.
//
//   bun scripts/update-loket-posters.ts                      -> dry-run: daftar event yang posternya diganti
//   bun scripts/update-loket-posters.ts --confirm=<nama-db>  -> tulis
import { sql } from "../src/db/client";

const CDN = "https://res.cloudinary.com/pbzbhdg3/image/upload";

/** Banner landscape utuh di tengah kanvas 4:5, latar atas-bawah = banner yang sama diblur & digelapkan. */
export const verticalFromBanner = (key: string) =>
  `${CDN}/c_fill,w_800,h_1000/e_blur:1800/e_brightness:-25/l_wavy:events:loket-${key},w_800,c_scale/fl_layer_apply,g_center/f_auto,q_auto/wavy/events/loket-${key}`;

/** Poster vertikal asli dari penyelenggara (sudah diunggah ke Cloudinary). */
const REAL: Record<string, string> = {
  wizardofoz: `${CDN}/f_auto,q_auto/wavy/events/loket-wizardofoz-poster`,
};

// judul event (sama dengan refresh-events-loket.ts) -> key aset Cloudinary
const EVENTS: Record<string, string> = {
  "SOHYANG JAKARTA CONCERT": "sohyang",
  "AKMU ASIA TOUR 2027 [AKDONGDEUL] IN JAKARTA": "akmu",
  "KONSER PENGHORMATAN KARYA B.ANDOESKA": "andoeska",
  "CASH CASH ANTHEM PARTY": "cashcash",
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

  if (confirmArg === undefined) {
    console.log(`\nDry-run, tidak ada yang ditulis. Jalankan ulang dengan --confirm=${dbName}.`);
    return;
  }
  if (confirmArg !== dbName) {
    console.error(`\n--confirm="${confirmArg}" tidak sama dengan nama database "${dbName}". Dibatalkan.`);
    process.exitCode = 2;
    return;
  }
  await sql.begin(async (tx) => {
    for (const p of plan) await tx`UPDATE events SET poster_url = ${p.next}, updated_at = now() WHERE id = ${p.id}`;
  });
  console.log(`\nSelesai: ${plan.length} poster diganti.`);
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
