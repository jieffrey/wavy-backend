// Isi jam selesai (events.end_date, migration 022) untuk event yang belum punya: jam mulai + N jam (default 3).
// Ini perkiraan supaya detail event menampilkan rentang "20:00 - 23:00 WIB"; EO/admin bisa mengoreksinya di form event.
// Event yang sudah punya end_date tidak disentuh, jadi aman dijalankan ulang.
//
//   bun scripts/fill-event-end.ts                          -> dry-run: daftar event yang akan diisi
//   bun scripts/fill-event-end.ts --hours=4                -> durasi lain (1-24 jam)
//   bun scripts/fill-event-end.ts --confirm=<nama-db>      -> tulis
//
// Syarat: migration sampai 022 (end_date) sudah jalan (scripts/migrate.ts).
import { sql } from "../src/db/client";

const url = new URL(process.env.DATABASE_URL!);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
const confirmArg = process.argv.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);
const hours = Number(process.argv.find((a) => a.startsWith("--hours="))?.slice("--hours=".length) ?? 3);

async function main() {
  console.log(`Target : ${url.hostname} / database "${dbName}"`);
  if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
    console.error("--hours harus bilangan bulat 1-24.");
    process.exitCode = 2;
    return;
  }
  const [mig] = await sql<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '022') AS ok`;
  if (!mig.ok) {
    console.error("Migration 022 (end_date) belum jalan. Jalankan scripts/migrate.ts dulu.");
    process.exitCode = 2;
    return;
  }
  const rows = await sql<{ id: number; title: string; date: Date }[]>`
    SELECT id, title, date FROM events WHERE end_date IS NULL ORDER BY date
  `;
  console.log(`\n${rows.length} event tanpa jam selesai, diisi jam mulai + ${hours} jam:`);
  for (const r of rows) console.log(`  #${r.id}  ${r.title}`);
  if (!rows.length) return;

  if (confirmArg === undefined) {
    console.log(`\nDry-run, tidak ada yang ditulis. Jalankan ulang dengan --confirm=${dbName}.`);
    return;
  }
  if (confirmArg !== dbName) {
    console.error(`\n--confirm="${confirmArg}" tidak sama dengan nama database "${dbName}". Dibatalkan.`);
    process.exitCode = 2;
    return;
  }
  const done = await sql`
    UPDATE events SET end_date = date + make_interval(hours => ${hours}), updated_at = now() WHERE end_date IS NULL
  `;
  console.log(`\nSelesai: ${done.count} event diisi.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
