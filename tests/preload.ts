// Dijalankan sebelum semua test (lihat bunfig.toml).
// Test TIDAK BOLEH memakai DATABASE_URL dari .env (NeonDB). Database test wajib:
//   - di-set lewat TEST_DATABASE_URL
//   - namanya berakhiran _test
//   - host lokal (localhost / 127.0.0.1)
// Skema public di database test di-DROP dan dibangun ulang setiap run.

import { afterAll } from "bun:test";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) {
  throw new Error(
    "TEST_DATABASE_URL belum di-set. Contoh: TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/wavy_test bun test"
  );
}

const parsed = new URL(testUrl);
const dbName = parsed.pathname.replace(/^\//, "");
if (!dbName.endsWith("_test")) {
  throw new Error(`Nama database test harus berakhiran _test (dapat: "${dbName}")`);
}
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname)) {
  throw new Error(`Database test harus lokal (dapat host: "${parsed.hostname}")`);
}

process.env.DATABASE_URL = testUrl;
process.env.DATABASE_SSL ??= "disable";
process.env.JWT_SECRET ??= "wavy-test-secret";
// kunci Ed25519 sekali pakai untuk QR tiket di test — selalu override,
// karena Bun otomatis memuat .env dan test tidak boleh memakai kunci asli
{
  const { generateSigningKey } = await import("../src/utils/ticket-signing");
  process.env.TICKET_SIGNING_KEY = generateSigningKey().TICKET_SIGNING_KEY;
  process.env.TICKET_SIGNING_KID = "test";
}

// .env asli berisi SMTP sungguhan: test tidak boleh mengirim email. Default mailer = sukses tanpa kirim;
// file test yang perlu memeriksa email mengganti mailer.send sendiri. Job pengingat tidak dijalankan di test.
process.env.REMINDER_JOB = "off";
{
  const { mailer } = await import("../src/utils/email");
  mailer.send = async () => ({ logged: false });
}

// import setelah env di-override supaya client.ts membaca URL test
const { sql } = await import("../src/db/client");
const { migrate } = await import("../src/db/migrate");

// skema test = skema produksi: db/migrations/*.sql yang sama dengan scripts/migrate.ts & db-reset.ts
await sql.unsafe("SET client_min_messages = warning; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
await migrate(sql);

// Satu client dipakai bersama semua file test; ditutup sekali di akhir run,
// bukan per file (kalau per file, file berikutnya kena CONNECTION_ENDED).
afterAll(async () => {
  await sql.end();
});
