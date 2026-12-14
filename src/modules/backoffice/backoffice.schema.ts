import { z } from "zod";
import { EVENT_TYPES } from "../../utils/event-types";

// ISO 8601 dengan offset, mis. "2026-12-01T10:00:00+07:00" atau "...Z".
// undefined = tidak diubah (saat update), null = tanpa batas.
const salesDate = z.string().datetime({ offset: true }).nullable().optional();
const nonEmpty = z.string().trim().min(1, "must not be empty");
// gambar: URL http(s) atau kosong (sama dengan CHECK event_images_url_check)
const imageUrl = z.union([z.literal(""), z.string().trim().url().max(1000).regex(/^https?:\/\//, "must be an http(s) URL")]);

const before = (a: string | null | undefined, b: string) => !a || new Date(a) < new Date(b);
const notAfter = (a: string | null | undefined, b: string) => !a || new Date(a) <= new Date(b);

// Aturan jendela penjualan juga dicek ulang di updateEvent setelah merge dengan nilai lama.
export const eventSchema = z
  .object({
    title: nonEmpty.pipe(z.string().max(200)),
    artist_id: z.number().int().positive(),
    // admin: EO pemilik event (default Wavy Official); EO: diabaikan (selalu dirinya). Tidak bisa diubah setelah dibuat.
    organizer_id: z.number().int().positive().optional(),
    category: z.string().max(80),
    // tipe event (filter "Semua Tipe"); undefined = 'lainnya' saat dibuat, tidak diubah saat update
    event_type: z.enum(EVENT_TYPES).optional(),
    venue: z.string().max(300),
    date: z.string().datetime({ offset: true }),
    // jam selesai opsional; undefined saat update = tidak diubah, null = dihapus
    end_date: z.string().datetime({ offset: true }).nullable().optional(),
    poster_url: imageUrl,
    // landscape 16:9; undefined saat update = tidak diubah
    banner_url: imageUrl.optional(),
    // HTML terbatas dari editor (paragraf, tebal, list, link); disanitasi saat dirender klien
    description: z.string().max(20000),
    sales_start_at: salesDate,
    sales_end_at: salesDate,
  })
  .refine(
    (e) => !e.sales_start_at || !e.sales_end_at || new Date(e.sales_end_at) > new Date(e.sales_start_at),
    { message: "sales_end_at must be after sales_start_at", path: ["sales_end_at"] }
  )
  .refine((e) => !e.end_date || new Date(e.end_date) > new Date(e.date), {
    message: "end_date must be after the event date",
    path: ["end_date"],
  })
  .refine((e) => notAfter(e.sales_end_at, e.date), {
    message: "sales_end_at must not be after the event date",
    path: ["sales_end_at"],
  })
  .refine((e) => before(e.sales_start_at, e.date), {
    message: "sales_start_at must be before the event date",
    path: ["sales_start_at"],
  });

export const ticketCategorySchema = z
  .object({
    name: nonEmpty.pipe(z.string().max(80)),
    price: z.number().nonnegative(),
    quota: z.number().int().positive(),
    benefits: z.string().max(1000).optional(),
    // NULL = ikut periode event; undefined saat update = tidak diubah
    sales_start_at: salesDate,
    sales_end_at: salesDate,
    is_active: z.boolean().optional(),
    // section = pilih section (kuota per kategori), seat = pilih kursi bernomor (kuota = jumlah kursi di venue)
    selection_mode: z.enum(["section", "seat"]).optional(),
  })
  .refine(
    (c) => !c.sales_start_at || !c.sales_end_at || new Date(c.sales_end_at) > new Date(c.sales_start_at),
    { message: "sales_end_at must be after sales_start_at", path: ["sales_end_at"] }
  );

export const categoryActiveSchema = z.object({ is_active: z.boolean() });

export const artistSchema = z.object({
  name: nonEmpty.pipe(z.string().max(120)),
  genre: z.string().max(80),
  photo_url: imageUrl,
  bio: z.string().max(5000),
  organizer_id: z.number().int().positive().optional(), // admin saja; EO = dirinya
});

export const imageSchema = z.object({ url: imageUrl.refine((u) => u !== "", "must not be empty") });
export const imageOrderSchema = z.object({ ids: z.array(z.number().int().positive()).max(20) });

export const termsSchema = z.object({
  terms: z
    .array(
      z.object({
        title: z.string().trim().max(120),
        items: z.array(z.string().trim().min(1, "must not be empty").max(1000)).max(50),
      })
    )
    .max(30),
});

// denah kursi: gambar (urut tampil) + keterangan singkat; images kosong = denah dihapus
export const seatmapSchema = z.object({
  name: z.string().trim().max(200).default(""),
  images: z.array(imageUrl.refine((u) => u !== "", "must not be empty")).max(6),
});

export const lineupSchema = z.object({ artist_ids: z.array(z.number().int().positive()).max(30) });

export const verifySchema = z.object({ approve: z.boolean() });
// pembayaran terlambat yang perlu refund: ditandai selesai setelah dana dikembalikan di luar sistem
// internal_note: wajib, hanya admin/EO. customer_message: opsional, tampil di halaman order customer.
export const refundHandledSchema = z.object({
  internal_note: z.string().trim().min(1, "must not be empty").max(500),
  customer_message: z.string().trim().max(500).optional().default(""),
});

// qr_code = isi QR (kamera), code = kode 12 karakter (Input kode). event_id = event ruang kerja yang sedang divalidasi.
export const scanSchema = z
  .object({
    qr_code: z.string().max(2000).optional(),
    code: z.string().trim().toUpperCase().max(32).optional(),
    event_id: z.number().int().positive().optional(),
  })
  .refine((s) => !!s.qr_code || !!s.code, { message: "qr_code or code is required", path: ["qr_code"] });
