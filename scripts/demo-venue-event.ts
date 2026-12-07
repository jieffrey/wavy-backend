// Siapkan satu event untuk demo venue 3D + pilih kursi LEWAT API BACKSTAGE (bukan query manual), mis. event 9 di Neon.
// Kredensial diisi sendiri lewat env (skrip tidak menyimpan / mencetak password):
//
//   WAVY_API=http://localhost:1420/api/v1  WAVY_ROLE=organizer|admin  WAVY_EMAIL=...  WAVY_PASSWORD=... \
//     bun scripts/demo-venue-event.ts --event=9                 -> dry-run: tampilkan rencana, tidak mengubah apa pun
//     bun scripts/demo-venue-event.ts --event=9 --apply         -> jalankan rencana
//
// Rencana (template arena-indoor, sama dengan yang sudah dipakai event):
//   - kategori section yang sudah ada tetap di floor (FES-1, VIP-1, VIP-2)
//   - kategori kursi bernomor baru (default "Tribun Kursi", selection_mode seat) dibuat bila belum ada,
//     periode jual mengikuti kategori section pertama, lalu dipetakan ke seluruh tribun (A*, B*)
//   - kuota kategori kursi disetel otomatis oleh backend = jumlah kursi
//   Opsi: --seat-name="Tribun Kursi" --seat-price=250000 --template=arena-indoor
//
// Membuat kategori baru = mengubah data event. Jalankan --apply hanya setelah disetujui pemilik event.

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
const API = process.env.WAVY_API;
const ROLE = process.env.WAVY_ROLE ?? "organizer";
const EMAIL = process.env.WAVY_EMAIL;
const PASSWORD = process.env.WAVY_PASSWORD;
const EVENT = Number(arg("event"));
const APPLY = process.argv.includes("--apply");
const SEAT_NAME = arg("seat-name") ?? "Tribun Kursi";
const SEAT_PRICE = Number(arg("seat-price") ?? 250_000);
const TEMPLATE = arg("template");

if (!API || !EMAIL || !PASSWORD || !Number.isInteger(EVENT) || EVENT < 1) {
  console.error("Butuh env WAVY_API, WAVY_EMAIL, WAVY_PASSWORD (opsional WAVY_ROLE) dan --event=<id>.");
  process.exit(1);
}

type Category = {
  id: number;
  name: string;
  price: string | number;
  quota: number;
  is_active: boolean;
  selection_mode: "section" | "seat";
  sales_start_at: string | null;
  sales_end_at: string | null;
};
type Template = { key: string; name: string; layout: { tiers: { prefix: string; sections: number }[]; floor: { key: string }[] } };

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

const { access_token: token } = await call<{ access_token: string }>("POST", "/backstage/login", undefined, {
  role: ROLE,
  email: EMAIL,
  password: PASSWORD,
});
const mapping = await call<{ template_key: string | null; sections: { key: string; category_id: number }[] }>(
  "GET",
  `/backstage/events/${EVENT}/venue`,
  token,
);
const categories = await call<Category[]>("GET", `/backstage/events/${EVENT}/ticket-categories`, token);
const templates = await call<Template[]>("GET", "/backstage/venue-templates", token);
const templateKey = TEMPLATE ?? mapping.template_key ?? "arena-indoor";
const template = templates.find((t) => t.key === templateKey);
if (!template) throw new Error(`template ${templateKey} tidak ada`);

const tierKeys = template.layout.tiers.flatMap((t) => Array.from({ length: t.sections }, (_, i) => `${t.prefix}${i + 1}`));
const floorKeys = template.layout.floor.map((f) => f.key);
const section = categories.find((c) => c.selection_mode === "section" && c.is_active);
const seat = categories.find((c) => c.selection_mode === "seat" && c.name === SEAT_NAME);
if (!section) throw new Error("tidak ada kategori section aktif untuk floor");

console.log(`Event ${EVENT}: template ${mapping.template_key ?? "-"} -> ${templateKey}`);
console.log(`Kategori sekarang: ${categories.map((c) => `${c.name} (${c.selection_mode}, kuota ${c.quota})`).join(", ")}`);
console.log(`Mapping sekarang: ${mapping.sections.map((s) => s.key).join(", ") || "-"}`);
console.log("Rencana:");
console.log(`  floor ${floorKeys.join(", ")} -> ${section.name} (section)`);
console.log(
  seat
    ? `  tribun ${tierKeys.length} section -> ${seat.name} (seat, sudah ada)`
    : `  BUAT kategori baru "${SEAT_NAME}" (seat, Rp${SEAT_PRICE}), lalu tribun ${tierKeys.length} section -> kategori itu`,
);
if (!APPLY) {
  console.log("Dry-run: tidak ada yang diubah. Tambahkan --apply untuk menjalankan.");
  process.exit(0);
}

const seatCat =
  seat ??
  (await call<Category>("POST", `/backstage/events/${EVENT}/ticket-categories`, token, {
    name: SEAT_NAME,
    price: SEAT_PRICE,
    quota: 1, // disetel ulang backend = jumlah kursi setelah mapping
    benefits: "Kursi bernomor di tribun, pilih kursi langsung di peta 3D",
    sales_start_at: section.sales_start_at,
    sales_end_at: section.sales_end_at,
    selection_mode: "seat",
  }));
const result = await call<{ sections: { key: string }[] }>("PUT", `/backstage/events/${EVENT}/venue`, token, {
  template_key: templateKey,
  sections: [
    ...floorKeys.map((key) => ({ key, category_id: section.id })),
    ...tierKeys.map((key) => ({ key, category_id: seatCat.id })),
  ],
});
const after = await call<Category[]>("GET", `/backstage/events/${EVENT}/ticket-categories`, token);
console.log(`Selesai: ${result.sections.length} section dipetakan.`);
console.log(after.map((c) => `  ${c.name} (${c.selection_mode}) kuota ${c.quota}`).join("\n"));
