// Buat pasangan kunci Ed25519 untuk QR tiket (PLAN-v3 §4). Tidak menulis file apa pun:
// salin dua baris env yang dicetak ke .env backend (JANGAN di-commit). Public key-nya otomatis
// tersedia di GET /api/v1/tickets/public-key.
//
//   bun scripts/gen-ticket-key.ts            -> kid default "k<tanggal>"
//   bun scripts/gen-ticket-key.ts --kid=k2   -> kid tertentu (mis. saat rotasi)
//
// Rotasi: kunci lama masuk TICKET_PUBLIC_KEYS_EXTRA="kidLama=<public key lama>" supaya tiket lama tetap sah.
import { generateSigningKey } from "../src/utils/ticket-signing";

const kid =
  process.argv.find((a) => a.startsWith("--kid="))?.slice("--kid=".length) ||
  `k${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
const { TICKET_SIGNING_KEY, public_key } = generateSigningKey();

console.log("# Tambahkan ke .env backend (rahasia, jangan di-commit):");
console.log(`TICKET_SIGNING_KEY=${TICKET_SIGNING_KEY}`);
console.log(`TICKET_SIGNING_KID=${kid}`);
console.log(`\n# Public key (boleh dibagikan; juga dikirim GET /tickets/public-key): ${public_key}`);
