// Membuat ulang hold kursi demo di event "Garuda Listrik Live 2027" (kategori "Kursi Tengah") untuk DATABASE LOKAL.
// Hold dari seed-demo-v3 hanya berlaku 10 menit; setelah itu peta kursi hanya menampilkan kursi terjual. Script ini
// menghidupkan lagi order pending demo (Pembeli Demo Tiga, A10 baris 2 kursi 11–12) beserta hold kursinya.
//
//   bun scripts/demo-holds.ts              -> hold & order berlaku 10 menit lagi
//   bun scripts/demo-holds.ts --minutes=30 -> berlaku 30 menit (1–120)
//
// Menolak jalan bila DATABASE_URL bukan host lokal (Neon / server lain): data demo di Neon tidak disentuh.
// Syarat: seed-demo-v3 sudah dijalankan di database lokal itu. Satu transaksi; gagal = tidak ada yang berubah.
// Menolak bila kursi demo sudah terjual ke order lain atau sedang ditahan pembeli lain (tidak menimpa data uji).

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const EVENT_TITLE = "Garuda Listrik Live 2027";
const CATEGORY = "Kursi Tengah";
const DEMO_HOLDS = [{ buyer: "demo.pembeli3@example.com", seats: [["A10", 2, 11], ["A10", 2, 12]] as [string, number, number][] }];

export function assertLocalDatabase(raw: string | undefined): string {
  if (!raw) throw new Error("DATABASE_URL belum di-set");
  let host: string;
  try {
    host = new URL(raw).hostname;
  } catch {
    throw new Error("DATABASE_URL tidak valid");
  }
  if (host.endsWith("neon.tech") || !LOCAL_HOSTS.has(host))
    throw new Error(`demo-holds hanya untuk database lokal; DATABASE_URL mengarah ke "${host}". Tidak ada yang diubah.`);
  return new URL(raw).pathname.replace(/^\//, "");
}

export function parseMinutes(argv: string[]): number {
  const arg = argv.find((a) => a.startsWith("--minutes="));
  if (!arg) return 10;
  const n = Number(arg.slice("--minutes=".length));
  if (!Number.isInteger(n) || n < 1 || n > 120) throw new Error("--minutes harus bilangan bulat 1–120");
  return n;
}

async function main() {
  const dbName = assertLocalDatabase(process.env.DATABASE_URL);
  const minutes = parseMinutes(process.argv.slice(2));
  // client DB baru dimuat setelah host dipastikan lokal
  const { sql } = await import("../src/db/client");
  try {
    const done = await sql.begin(async (tx) => {
      const [cat] = await tx<{ event_id: number; id: number }[]>`
        SELECT e.id AS event_id, tc.id FROM events e JOIN ticket_categories tc ON tc.event_id = e.id
        WHERE e.title = ${EVENT_TITLE} AND tc.name = ${CATEGORY} AND tc.selection_mode = 'seat'
      `;
      if (!cat) throw new Error(`event "${EVENT_TITLE}" / kategori "${CATEGORY}" tidak ada — jalankan seed-demo-v3 dulu`);
      const out: string[] = [];
      for (const d of DEMO_HOLDS) {
        const seats = await tx<{ id: number; status: string; order_id: number | null }[]>`
          SELECT s.id, s.status, s.order_id FROM event_seats s
          JOIN unnest(${d.seats.map((x) => x[0])}::text[], ${d.seats.map((x) => x[1])}::int[], ${d.seats.map((x) => x[2])}::int[])
            AS q(section_key, row_no, seat_no)
            ON s.section_key = q.section_key AND s.row_no = q.row_no AND s.seat_no = q.seat_no
          WHERE s.event_id = ${cat.event_id}
          FOR UPDATE OF s
        `;
        if (seats.length !== d.seats.length) throw new Error(`kursi demo ${JSON.stringify(d.seats)} tidak ada (mapping berubah?)`);
        const ids = seats.map((s) => s.id);
        // order pending demo milik pembeli ini dengan persis kursi tersebut
        const [order] = await tx<{ id: number; status: string; customer_id: number }[]>`
          SELECT o.id, o.status, o.customer_id FROM orders o JOIN customers c ON c.id = o.customer_id
          WHERE o.ticket_category_id = ${cat.id} AND c.email = ${d.buyer}
            AND o.status IN ('pending_payment', 'expired', 'cancelled') AND NOT EXISTS (SELECT 1 FROM payment_refunds r WHERE r.order_id = o.id)
            AND (SELECT array_agg(oh.seat_id ORDER BY oh.seat_id) FROM order_holders oh WHERE oh.order_id = o.id)
                = (SELECT array_agg(x ORDER BY x) FROM unnest(${ids}::bigint[]) x)
          ORDER BY o.id DESC LIMIT 1
          FOR UPDATE OF o
        `;
        if (!order) throw new Error(`order demo ${d.buyer} untuk kursi ${JSON.stringify(d.seats)} tidak ditemukan`);
        const sold = seats.filter((s) => s.status === "sold" && s.order_id !== order.id);
        if (sold.length) throw new Error(`kursi demo sudah terjual ke order lain (${sold.map((s) => s.id).join(", ")}); tidak diubah`);
        const [other] = await tx`
          SELECT 1 FROM seat_holds WHERE seat_id IN ${tx(ids)} AND expires_at > now()
            AND (order_id IS NULL OR order_id <> ${order.id})
        `;
        if (other) throw new Error("kursi demo sedang ditahan pembeli lain; tunggu hold-nya habis lalu jalankan lagi");

        await tx`UPDATE orders SET status = 'pending_payment', expires_at = now() + make_interval(mins => ${minutes})
                 WHERE id = ${order.id}`;
        await tx`DELETE FROM seat_holds WHERE seat_id IN ${tx(ids)}`;
        await tx`
          INSERT INTO seat_holds (seat_id, event_id, customer_id, order_id, expires_at)
          SELECT unnest(${ids}::bigint[]), ${cat.event_id}, ${order.customer_id}, ${order.id}, now() + make_interval(mins => ${minutes})
        `;
        out.push(`order #${order.id} (${d.buyer}, sebelumnya ${order.status}): ${d.seats.map((s) => `${s[0]} baris ${s[1]} kursi ${s[2]}`).join(", ")}`);
      }
      return out;
    });
    console.log(`[demo-holds] database lokal "${dbName}": hold berlaku ${minutes} menit`);
    for (const line of done) console.log(`  - ${line}`);
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[demo-holds] ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
