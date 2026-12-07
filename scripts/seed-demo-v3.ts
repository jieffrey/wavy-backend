// Data demo FIKTIF v3 (PLAN-v3 §8): 4 role. Semua nama, venue, dan email karangan (domain example.com).
// Menulis ke database di DATABASE_URL (.env = Neon). TIDAK pernah dijalankan otomatis (bukan bagian migrate/test).
//
//   bun scripts/seed-demo-v3.ts                      -> dry-run: tampilkan target & isi yang akan dibuat
//   bun scripts/seed-demo-v3.ts --confirm=<nama-db>  -> tulis (nama harus sama dengan database di DATABASE_URL)
//
// Syarat: semua migration sudah jalan (002 skema v3, 003 profil pelanggan, ... 008 venue) — scripts/db-reset.ts atau scripts/migrate.ts —
// dan belum ada data demo.
// Butuh TICKET_SIGNING_KEY (QR Ed25519) yang SAMA dengan backend, supaya QR hasil seed lolos verifikasi.
// Kata sandi akun demo dibuat acak tiap run dan hanya dicetak di output (tidak disimpan di repo).
// Semua ditulis dalam satu transaksi; gagal = tidak ada yang ditulis.
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { sql } from "../src/db/client";
import { newTicketCode, publicKeys, signQr } from "../src/utils/ticket-signing";
import { resyncEventSeats } from "../src/modules/venue/seat.service";

const DAY = 86_400_000;
// tanggal relatif hari ini, jam WIB
const at = (days: number, hour = 19) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(hour - 7, 0, 0, 0);
  return d;
};
const password = () => randomBytes(9).toString("base64url");

type OrgKey = "official" | "gelombang" | "senja";
type CategorySeed = {
  name: string;
  price: number;
  quota: number;
  benefits: string;
  start?: Date | null;
  end?: Date | null;
  active?: boolean;
  /** "seat" = pilih kursi bernomor (migration 009); kuota disetel = jumlah kursi section yang dipetakan */
  mode?: "seat";
};
type OrderSeed = {
  category: string;
  quantity: number;
  buyer: number; // indeks CUSTOMERS
  status: "paid" | "pending_payment" | "expired" | "cancelled";
  scanned?: number; // jumlah tiket yang sudah discan staff
  conflict?: boolean; // scan ganda dari perangkat lain (tercatat di scan_conflicts)
  seats?: [string, number, number][]; // kategori seat: [section, baris, kursi] per tiket
};
type EventSeed = {
  key: string;
  org: OrgKey;
  title: string;
  artist: string;
  lineup?: string[];
  category: string;
  venue: string;
  date: Date;
  salesStart: Date | null;
  salesEnd: Date | null;
  status: "draft" | "published" | "closed";
  note: string;
  categories: CategorySeed[];
  orders?: OrderSeed[];
  staff?: number[]; // indeks staff EO yang ditugaskan
  // venue 3D (migration 008): template + section -> nama kategori; section lain = belum dipetakan
  venue3d?: { template: "stadium-outdoor" | "arena-indoor"; sections: [string, string][] };
};

// section tribun prefix+from..prefix+to -> kategori
const tierRange = (prefix: string, from: number, to: number, category: string): [string, string][] =>
  Array.from({ length: to - from + 1 }, (_, i) => [`${prefix}${from + i}`, category]);

const ORGS: Record<Exclude<OrgKey, "official">, { name: string; email: string; status: "active" | "pending"; whatsapp: string; event_types: string; social: string }> = {
  gelombang: {
    name: "Gelombang Kreatif",
    email: "eo.gelombang@example.com",
    status: "active",
    whatsapp: "+62 811 0000 1111",
    event_types: "Konser musik indie, festival kampus",
    social: "https://example.com/gelombang-kreatif",
  },
  senja: {
    name: "Nada Senja Organizer",
    email: "eo.nadasenja@example.com",
    status: "pending",
    whatsapp: "+62 812 0000 2222",
    event_types: "Konser akustik, acara komunitas",
    social: "https://example.com/nada-senja",
  },
};

const ARTISTS: { org: OrgKey; name: string; genre: string; bio: string }[] = [
  { org: "official", name: "Garuda Listrik", genre: "Rock", bio: "Band rock fiktif dengan empat personel." },
  { org: "official", name: "Kopi Pagi Collective", genre: "Jazz", bio: "Kolektif jazz rekaan untuk data demo." },
  { org: "official", name: "Tawa Tengah Malam", genre: "Komedi", bio: "Grup stand-up comedy rekaan." },
  { org: "gelombang", name: "Ritme Kota", genre: "Electronic", bio: "Proyek musik elektronik fiktif." },
  { org: "gelombang", name: "Langit Jingga", genre: "Indie", bio: "Band indie rekaan dari Yogyakarta." },
  { org: "gelombang", name: "Suara Pesisir", genre: "Folk", bio: "Duo folk fiktif." },
];

const STAFF: Record<Exclude<OrgKey, "senja">, { name: string; email: string }[]> = {
  official: [
    { name: "Petugas Official Satu", email: "staff.official1@example.com" },
    { name: "Petugas Official Dua", email: "staff.official2@example.com" },
  ],
  gelombang: [
    { name: "Petugas Gelombang Satu", email: "staff.gelombang1@example.com" },
    { name: "Petugas Gelombang Dua", email: "staff.gelombang2@example.com" },
  ],
};

// Profil lengkap (migration 003) supaya halaman Informasi Personal (/me) langsung terisi; foto profil dibiarkan kosong.
// name = depan + belakang, sama dengan aturan PATCH /me. Data pemesan fiktif (NIK pola 9999..., WA 62812000000xx):
// wa = nomor WhatsApp ternormalisasi yang disimpan di order (aturan checkout), phone = isian profil.
const CUSTOMERS = [
  { email: "demo.pembeli1@example.com", first: "Pembeli", last: "Demo Satu", phone: "+62 81200000001", wa: "6281200000001", nik: "9999010101000001", birth: "1999-04-12", gender: "L" },
  { email: "demo.pembeli2@example.com", first: "Pembeli", last: "Demo Dua", phone: "+62 81200000002", wa: "6281200000002", nik: "9999010101000002", birth: "2001-09-23", gender: "P" },
  { email: "demo.pembeli3@example.com", first: "Pembeli", last: "Demo Tiga", phone: "+62 81200000003", wa: "6281200000003", nik: "9999010101000003", birth: "2003-01-05", gender: "P" },
].map((c) => ({ ...c, name: `${c.first} ${c.last}` }));
// pemegang tiket ke-n: tiket 1 = pemesan, sisanya teman fiktif
const holderOf = (buyer: (typeof CUSTOMERS)[number], n: number) =>
  n === 0 ? { name: buyer.name, nik: buyer.nik } : { name: `Teman ${n} ${buyer.name.split(" ").pop()}`, nik: `${buyer.nik.slice(0, 11)}${n}${buyer.nik.slice(-4)}` };

const TERMS = [
  { title: "Tiket", items: ["Satu QR berlaku untuk satu orang.", "Tiket tidak dapat dikembalikan kecuali acara dibatalkan."] },
  { title: "Di lokasi", items: ["Dilarang membawa senjata tajam dan minuman keras.", "Tunjukkan QR dan identitas di pintu masuk."] },
];

const EVENTS: EventSeed[] = [
  {
    key: "official-open",
    org: "official",
    title: "Garuda Listrik Live 2027",
    artist: "Garuda Listrik",
    lineup: ["Kopi Pagi Collective"],
    category: "Musik",
    venue: "Lapangan Merdeka Fiktif, Jakarta",
    date: at(30),
    salesStart: at(-10, 10),
    salesEnd: at(29, 23),
    status: "published",
    note: "tayang; kategori: Presale berakhir, Reguler terbuka, VIP nonaktif, Festival belum dibuka",
    categories: [
      { name: "Presale", price: 250_000, quota: 50, benefits: "Harga awal", start: at(-10, 10), end: at(-3, 23) },
      { name: "Reguler", price: 350_000, quota: 300, benefits: "Area festival" },
      { name: "VIP", price: 900_000, quota: 40, benefits: "Area depan, merchandise", active: false },
      { name: "Festival Hari-H", price: 400_000, quota: 100, benefits: "Dijual mendekati hari-H", start: at(20, 10), end: at(29, 23) },
      { name: "Tribun Atas", price: 200_000, quota: 12, benefits: "Tribun atas, pandangan penuh ke panggung" },
      { name: "Kursi Tengah", price: 600_000, quota: 1, benefits: "Kursi bernomor di tribun bawah tengah, hadap panggung", mode: "seat" },
      { name: "VIP Floor Kursi", price: 1_200_000, quota: 1, benefits: "Kursi bernomor di floor depan panggung", mode: "seat" },
    ],
    orders: [
      { category: "Tribun Atas", quantity: 4, buyer: 0, status: "paid" },
      { category: "Tribun Atas", quantity: 4, buyer: 1, status: "paid" },
      { category: "Tribun Atas", quantity: 2, buyer: 2, status: "paid" },
      { category: "Presale", quantity: 2, buyer: 0, status: "paid" },
      { category: "Reguler", quantity: 1, buyer: 1, status: "paid" },
      { category: "Reguler", quantity: 2, buyer: 2, status: "pending_payment" },
      { category: "Reguler", quantity: 1, buyer: 1, status: "expired" },
      { category: "Reguler", quantity: 1, buyer: 2, status: "cancelled" },
      // kursi bernomor: terjual (2 order) dan sedang ditahan order pending
      { category: "Kursi Tengah", quantity: 4, buyer: 0, status: "paid", seats: [["A10", 1, 10], ["A10", 1, 11], ["A10", 1, 12], ["A10", 1, 13]] },
      { category: "Kursi Tengah", quantity: 2, buyer: 1, status: "paid", seats: [["A11", 3, 8], ["A11", 3, 9]] },
      { category: "Kursi Tengah", quantity: 2, buyer: 2, status: "pending_payment", seats: [["A10", 2, 11], ["A10", 2, 12]] },
      { category: "Kursi Tengah", quantity: 4, buyer: 1, status: "paid", seats: [["A9", 3, 4], ["A9", 3, 5], ["A9", 3, 6], ["A9", 3, 7]] },
      { category: "Kursi Tengah", quantity: 2, buyer: 2, status: "paid", seats: [["A12", 5, 9], ["A12", 5, 10]] },
      // kursi bernomor di floor (VIP Floor Kursi): pemilihan per kursi juga di blok floor
      { category: "VIP Floor Kursi", quantity: 4, buyer: 0, status: "paid", seats: [["VIP-1", 1, 5], ["VIP-1", 1, 6], ["VIP-1", 1, 7], ["VIP-1", 1, 8]] },
      { category: "VIP Floor Kursi", quantity: 2, buyer: 2, status: "paid", seats: [["VIP-2", 2, 10], ["VIP-2", 2, 11]] },
    ],
    staff: [0, 1],
    // semua status section: tersedia (Reguler), hampir habis (Tribun Atas), periode lewat (Presale),
    // belum dibuka (Festival Hari-H); campuran kategori section + kursi bernomor (Kursi Tengah di tribun,
    // VIP Floor Kursi di floor). VIP (nonaktif) tidak dipetakan.
    venue3d: {
      template: "stadium-outdoor",
      sections: [
        ...tierRange("A", 1, 8, "Reguler"),
        ...tierRange("A", 9, 12, "Kursi Tengah"),
        ...tierRange("A", 13, 20, "Reguler"),
        ...tierRange("B", 1, 12, "Tribun Atas"),
        ...tierRange("B", 13, 24, "Presale"),
        ["VIP-1", "VIP Floor Kursi"], ["VIP-2", "VIP Floor Kursi"],
        ["FES-1", "Festival Hari-H"], ["FES-2", "Festival Hari-H"], ["FES-3", "Festival Hari-H"],
      ],
    },
  },
  {
    key: "official-soldout",
    org: "official",
    title: "Kopi Pagi Jazz Night",
    artist: "Kopi Pagi Collective",
    category: "Musik",
    venue: "Aula Teratai, Yogyakarta",
    date: at(21),
    salesStart: at(-10, 10),
    salesEnd: at(20, 23),
    status: "published",
    note: "tiket habis (sold out)",
    categories: [{ name: "Reguler", price: 300_000, quota: 8, benefits: "Kursi bernomor" }],
    // tiket habis: semua section abu-abu
    venue3d: {
      template: "arena-indoor",
      sections: [...tierRange("A", 1, 14, "Reguler"), ...tierRange("B", 1, 16, "Reguler"), ["VIP-1", "Reguler"], ["VIP-2", "Reguler"], ["FES-1", "Reguler"]],
    },
    orders: [
      { category: "Reguler", quantity: 4, buyer: 0, status: "paid" },
      { category: "Reguler", quantity: 4, buyer: 1, status: "paid" },
    ],
  },
  {
    key: "official-draft",
    org: "official",
    title: "Tawa Tengah Malam Tour",
    artist: "Tawa Tengah Malam",
    category: "Komedi",
    venue: "Teater Anggrek, Semarang",
    date: at(45),
    salesStart: null,
    salesEnd: null,
    status: "draft",
    note: "draft tanpa kategori (tidak tampil publik)",
    categories: [],
  },
  {
    key: "gelombang-today",
    org: "gelombang",
    title: "Ritme Kota: Malam Elektronik",
    artist: "Ritme Kota",
    lineup: ["Langit Jingga"],
    category: "Musik",
    venue: "Hall Cempaka, Surabaya",
    date: at(0, 23),
    salesStart: at(-20, 10),
    salesEnd: at(0, 18),
    status: "published",
    note: "hari ini — untuk latihan scan staff (ada tiket sudah discan + 1 scan ganda)",
    categories: [
      { name: "Early Bird", price: 150_000, quota: 30, benefits: "Harga awal", start: at(-20, 10), end: at(-10, 23) },
      { name: "Reguler", price: 200_000, quota: 200, benefits: "Area berdiri" },
    ],
    orders: [
      { category: "Early Bird", quantity: 4, buyer: 0, status: "paid", scanned: 2, conflict: true },
      { category: "Reguler", quantity: 3, buyer: 1, status: "paid", scanned: 1 },
      { category: "Reguler", quantity: 2, buyer: 2, status: "paid" },
    ],
    staff: [0, 1],
  },
  {
    key: "gelombang-upcoming",
    org: "gelombang",
    title: "Langit Jingga: Pulang ke Kota",
    artist: "Langit Jingga",
    category: "Musik",
    venue: "Gedung Serbaguna Mawar, Bandung",
    date: at(60),
    salesStart: at(7, 10),
    salesEnd: at(58, 23),
    status: "published",
    note: "penjualan belum dibuka (upcoming)",
    categories: [
      { name: "Festival", price: 175_000, quota: 400, benefits: "Area festival" },
      { name: "Tribun", price: 125_000, quota: 600, benefits: "Kursi tribun" },
    ],
    staff: [1],
  },
  {
    key: "gelombang-closed",
    org: "gelombang",
    title: "Suara Pesisir Akustik",
    artist: "Suara Pesisir",
    category: "Musik",
    venue: "Kafe Pelabuhan Fiktif, Makassar",
    date: at(14),
    salesStart: at(-20, 10),
    salesEnd: at(13, 23),
    status: "closed",
    note: "penjualan ditutup EO (bisa \"Buka lagi\")",
    categories: [{ name: "Reguler", price: 90_000, quota: 80, benefits: "Kursi bebas" }],
    orders: [{ category: "Reguler", quantity: 2, buyer: 2, status: "paid" }],
  },
  {
    key: "gelombang-ended",
    org: "gelombang",
    title: "Ritme Kota Pemanasan",
    artist: "Ritme Kota",
    category: "Musik",
    venue: "Hall Cempaka, Surabaya",
    date: at(-5),
    salesStart: at(-30, 10),
    salesEnd: at(-6, 23),
    status: "published",
    note: "sudah berakhir (tab Berakhir)",
    categories: [{ name: "Reguler", price: 100_000, quota: 50, benefits: "Area berdiri" }],
    orders: [{ category: "Reguler", quantity: 2, buyer: 0, status: "paid", scanned: 2 }],
    staff: [0],
  },
  {
    key: "gelombang-draft",
    org: "gelombang",
    title: "Festival Kampus Gelombang",
    artist: "Langit Jingga",
    category: "Festival",
    venue: "Kampus Fiktif, Malang",
    date: at(90),
    salesStart: null,
    salesEnd: null,
    status: "draft",
    note: "draft dengan kategori (siap dipublikasikan)",
    categories: [{ name: "Mahasiswa", price: 50_000, quota: 500, benefits: "Wajib kartu mahasiswa" }],
  },
];

const url = new URL(process.env.DATABASE_URL!);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
const confirmArg = process.argv.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);

async function main() {
  console.log(`Target : ${url.hostname} / database "${dbName}"`);
  console.log(
    `Isi    : admin demo, EO Wavy Official + ${Object.keys(ORGS).length} EO fiktif, ` +
      `${Object.values(STAFF).flat().length} staff, ${ARTISTS.length} artis, ${EVENTS.length} event, ${CUSTOMERS.length} pelanggan`
  );
  for (const e of EVENTS) console.log(`  - [${e.org}] ${e.title} — ${e.note}`);

  const [schema] = await sql<{ ok: boolean }[]>`SELECT to_regclass('public.organizers') IS NOT NULL AS ok`;
  if (!schema.ok) throw new Error("skema v3 belum ada; jalankan scripts/db-reset.ts atau scripts/migrate.ts dulu");
  const [profile] = await sql<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '008') AS ok`;
  if (!profile.ok) throw new Error("skema belum terbaru (butuh sampai migration 008 venue); jalankan scripts/migrate.ts dulu");
  const existing = await sql<{ email: string }[]>`SELECT email FROM organizers WHERE email IN ${sql(Object.values(ORGS).map((o) => o.email))}`;
  if (existing.length) throw new Error(`data demo sudah ada (EO: ${existing.map((r) => r.email).join(", ")}); tidak ditulis ulang`);
  const kid = publicKeys()[0].kid; // gagal di sini bila TICKET_SIGNING_KEY belum di-set
  console.log(`Kunci QR: kid "${kid}" (harus sama dengan TICKET_SIGNING_KEY backend)`);

  if (confirmArg === undefined) {
    console.log(`\nDry-run, tidak ada yang ditulis. Jalankan ulang dengan --confirm=${dbName}.`);
    return;
  }
  if (confirmArg !== dbName) {
    console.error(`\n--confirm="${confirmArg}" tidak sama dengan nama database "${dbName}". Dibatalkan.`);
    process.exitCode = 2;
    return;
  }

  const credentials: { role: string; email: string; password: string }[] = [];

  await sql.begin(async (tx) => {
    // admin demo (admin lain yang dipertahankan db-reset tetap ada)
    const adminPw = password();
    const [admin] = await tx<{ id: number }[]>`
      INSERT INTO admins (name, email, password) VALUES ('Admin Demo', 'admin.demo@example.com', ${bcrypt.hashSync(adminPw, 10)})
      ON CONFLICT (email) DO UPDATE SET password = EXCLUDED.password
      RETURNING id
    `;
    credentials.push({ role: "admin", email: "admin.demo@example.com", password: adminPw });

    const orgId: Record<OrgKey, number> = {
      official: (await tx<{ id: number }[]>`SELECT id FROM organizers WHERE is_official`)[0].id,
      gelombang: 0,
      senja: 0,
    };
    for (const [key, o] of Object.entries(ORGS) as [Exclude<OrgKey, "official">, (typeof ORGS)["gelombang"]][]) {
      const pw = password();
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO organizers (name, email, password, status, whatsapp, event_types, social_link, email_verified_at, reviewed_at, reviewed_by)
        VALUES (${o.name}, ${o.email}, ${bcrypt.hashSync(pw, 10)}, ${o.status}, ${o.whatsapp}, ${o.event_types}, ${o.social},
                now() - interval '3 days', ${o.status === "active" ? new Date(Date.now() - 2 * DAY) : null},
                ${o.status === "active" ? admin.id : null})
        RETURNING id
      `;
      orgId[key] = row.id;
      credentials.push({ role: `EO (${o.status})`, email: o.email, password: pw });
    }

    const staffIds: Record<Exclude<OrgKey, "senja">, number[]> = { official: [], gelombang: [] };
    for (const [key, list] of Object.entries(STAFF) as [Exclude<OrgKey, "senja">, { name: string; email: string }[]][]) {
      for (const s of list) {
        const pw = password();
        const [row] = await tx<{ id: number }[]>`
          INSERT INTO staff (organizer_id, name, email, password, created_by_admin)
          VALUES (${orgId[key]}, ${s.name}, ${s.email}, ${bcrypt.hashSync(pw, 10)}, ${key === "official" ? admin.id : null})
          RETURNING id
        `;
        staffIds[key].push(row.id);
        credentials.push({ role: `staff ${key}`, email: s.email, password: pw });
      }
    }

    const artistId = new Map<string, number>();
    for (const a of ARTISTS) {
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO artists (organizer_id, name, genre, photo_url, bio) VALUES (${orgId[a.org]}, ${a.name}, ${a.genre}, '', ${a.bio})
        RETURNING id
      `;
      artistId.set(a.name, row.id);
    }

    const customerIds: number[] = [];
    for (const [i, c] of CUSTOMERS.entries()) {
      // semua pembeli punya profil (migration 003); hanya pembeli 1 yang "simpan ke profil" di checkout (NIK ikut tersimpan)
      const saved = i === 0;
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO customers (email, name, first_name, last_name, phone, id_number, birth_date, gender)
        VALUES (${c.email}, ${c.name}, ${c.first}, ${c.last}, ${c.phone}, ${saved ? c.nik : ""}, ${c.birth}, ${c.gender})
        ON CONFLICT (email) DO UPDATE SET
          name = EXCLUDED.name, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
          phone = EXCLUDED.phone, id_number = EXCLUDED.id_number, birth_date = EXCLUDED.birth_date, gender = EXCLUDED.gender
        RETURNING id
      `;
      customerIds.push(row.id);
    }

    for (const e of EVENTS) {
      const [ev] = await tx<{ id: number }[]>`
        INSERT INTO events (organizer_id, artist_id, created_by, title, category, venue, date, description, terms,
                            status, sales_start_at, sales_end_at)
        VALUES (${orgId[e.org]}, ${artistId.get(e.artist)!}, ${e.org === "official" ? admin.id : null}, ${e.title}, ${e.category},
                ${e.venue}, ${e.date},
                ${`<p>Konser rekaan untuk demo Wavy: <strong>${e.note}</strong>.</p><ul><li>Pintu dibuka 1 jam sebelum acara.</li><li>Semua data di halaman ini fiktif.</li></ul>`},
                ${tx.json(TERMS)}, ${e.status}, ${e.salesStart}, ${e.salesEnd})
        RETURNING id
      `;
      for (const [i, name] of (e.lineup ?? []).entries()) {
        await tx`
          INSERT INTO event_lineup (event_id, artist_id, organizer_id, sort_order)
          VALUES (${ev.id}, ${artistId.get(name)!}, ${orgId[e.org]}, ${i})
        `;
      }
      const catId = new Map<string, number>();
      for (const c of e.categories) {
        const [cat] = await tx<{ id: number }[]>`
          INSERT INTO ticket_categories (event_id, name, price, quota, benefits, sales_start_at, sales_end_at, is_active, selection_mode)
          VALUES (${ev.id}, ${c.name}, ${c.price}, ${c.quota}, ${c.benefits}, ${c.start ?? null}, ${c.end ?? null}, ${c.active ?? true},
                  ${c.mode ?? "section"})
          RETURNING id
        `;
        catId.set(c.name, cat.id);
      }
      if (e.venue3d) {
        await tx`UPDATE events SET venue_template = ${e.venue3d.template} WHERE id = ${ev.id}`;
        for (const [key, category] of e.venue3d.sections) {
          await tx`INSERT INTO event_venue_sections (event_id, section_key, ticket_category_id)
                   VALUES (${ev.id}, ${key}, ${catId.get(category)!})`;
        }
        // kursi untuk kategori seat dibuat dari layout template (sama dengan PUT venue di backstage)
        const seats = await resyncEventSeats(tx, ev.id);
        if (!seats.ok) throw new Error(seats.error);
      }
      const seatId = async (section: string, row: number, seat: number) => {
        const [s] = await tx<{ id: number }[]>`
          SELECT id FROM event_seats WHERE event_id = ${ev.id} AND section_key = ${section} AND row_no = ${row} AND seat_no = ${seat}
        `;
        if (!s) throw new Error(`kursi ${section}/${row}/${seat} tidak ada`);
        return s.id;
      };
      const assigned = e.org === "senja" ? [] : (e.staff ?? []).map((i) => staffIds[e.org as "official" | "gelombang"][i]);
      for (const sid of assigned) {
        await tx`
          INSERT INTO event_staff (event_id, staff_id, organizer_id, assigned_at)
          VALUES (${ev.id}, ${sid}, ${orgId[e.org]}, now() - interval '7 days')
        `;
      }

      for (const o of e.orders ?? []) {
        const category = e.categories.find((c) => c.name === o.category)!;
        const categoryId = catId.get(o.category)!;
        const buyer = CUSTOMERS[o.buyer];
        const created = new Date(Date.now() - 2 * DAY);
        const [order] = await tx<{ id: number }[]>`
          INSERT INTO orders (customer_id, event_id, ticket_category_id, quantity, total_price, status, expires_at, created_at,
                              paid_at, payment_method, verified_by, verified_by_organizer, full_name, email, wa_consent,
                              phone, id_number, birth_date, gender)
          VALUES (${customerIds[o.buyer]}, ${ev.id}, ${categoryId}, ${o.quantity}, ${category.price * o.quantity}, ${o.status},
                  ${o.status === "pending_payment" ? new Date(Date.now() + 10 * 60_000) : new Date(created.getTime() + 15 * 60_000)},
                  ${o.status === "pending_payment" ? new Date() : created},
                  ${o.status === "paid" ? created : null},
                  ${o.status === "paid" ? "manual" : null},
                  ${o.status === "paid" && e.org === "official" ? admin.id : null},
                  ${o.status === "paid" && e.org !== "official" ? orgId[e.org] : null},
                  ${buyer.name}, ${buyer.email}, 'Tidak', ${buyer.wa}, ${buyer.nik}, ${buyer.birth}, ${buyer.gender})
          RETURNING id
        `;
        const orderSeats = await Promise.all((o.seats ?? []).map(([sec, row, seat]) => seatId(sec, row, seat)));
        for (let t = 0; t < o.quantity; t++) {
          const h = holderOf(buyer, t);
          await tx`INSERT INTO order_holders (order_id, position, full_name, id_number, seat_id)
                   VALUES (${order.id}, ${t + 1}, ${h.name}, ${h.nik}, ${orderSeats[t] ?? null})`;
        }
        if (orderSeats.length && o.status === "pending_payment")
          await tx`INSERT INTO seat_holds (seat_id, event_id, customer_id, order_id, expires_at)
                   SELECT unnest(${orderSeats}::bigint[]), ${ev.id}, ${customerIds[o.buyer]}, ${order.id}, expires_at
                   FROM orders WHERE id = ${order.id}`;
        if (orderSeats.length && o.status === "paid")
          await tx`UPDATE event_seats SET status = 'sold', order_id = ${order.id} WHERE id IN ${tx(orderSeats)}`;
        await tx`INSERT INTO order_consents (order_id, customer_id, consent_type, version)
                 VALUES (${order.id}, ${customerIds[o.buyer]}, 'terms', '2026-11-28'),
                        (${order.id}, ${customerIds[o.buyer]}, 'data_processing', '2026-11-28')`;
        if (o.status !== "paid") continue;
        await tx`UPDATE ticket_categories SET sold = sold + ${o.quantity} WHERE id = ${categoryId}`;
        for (let t = 0; t < o.quantity; t++) {
          const code = newTicketCode();
          const isScanned = t < (o.scanned ?? 0);
          const staffId = assigned[0] ?? null;
          const scannedAt = isScanned ? new Date(Math.min(e.date.getTime(), Date.now()) - (30 - t) * 60_000) : null;
          const [ticket] = await tx<{ id: number }[]>`
            INSERT INTO tickets (order_id, owner_id, code, qr_code, is_scanned, scanned_at, scanned_by_staff, scanned_device,
                                 holder_name, holder_id_number, seat_id)
            VALUES (${order.id}, ${customerIds[o.buyer]}, ${code}, ${signQr(code, ev.id)}, ${isScanned}, ${scannedAt},
                    ${isScanned ? staffId : null}, ${isScanned ? "demo-hp-1" : ""}, ${holderOf(buyer, t).name}, ${holderOf(buyer, t).nik},
                    ${orderSeats[t] ?? null})
            RETURNING id
          `;
          // scan ganda: perangkat petugas kedua memindai tiket yang sama 2 menit kemudian
          if (isScanned && o.conflict && t === 0 && assigned[1]) {
            await tx`
              INSERT INTO scan_conflicts (ticket_id, ticket_code, event_id, scanned_by_staff, client_scan_id, device_id, scanned_at, reason)
              VALUES (${ticket.id}, ${code}, ${ev.id}, ${assigned[1]}, ${crypto.randomUUID()}, 'demo-hp-2',
                      ${new Date(scannedAt!.getTime() + 2 * 60_000)}, 'already_scanned')
            `;
          }
        }
      }
    }
  });

  console.log("\nSelesai: data demo fiktif ditulis. Akun demo (simpan sendiri, tidak dicetak ulang):");
  for (const c of credentials) console.log(`  ${c.role.padEnd(18)} ${c.email.padEnd(32)} ${c.password}`);
  console.log(`  ${"pelanggan".padEnd(18)} ${CUSTOMERS.map((c) => c.email).join(", ")} (masuk dengan OTP email)`);
}

try {
  await main();
} catch (err) {
  console.error("seed-demo-v3 gagal (tidak ada yang ditulis):", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
