import { z } from "zod";
import { birthDateField, emailField, fullNameField, nikField, waNumberField } from "../../utils/buyer-data";
import { PAYMENT_CHANNEL_IDS } from "../../utils/payment-mode";
import { PROTECTION_PACKAGES } from "../../utils/order-fees";

export const MAX_TICKETS_PER_ORDER = 4;

// pemegang tiket ke-n (urutan = urutan tiket yang terbit saat lunas)
const holderSchema = z.object({ full_name: fullNameField, id_number: nikField });

// POST /orders: data pemesan + pemegang per tiket + persetujuan wajib (PRD §4, aturan sama dengan klien).
export const createOrderSchema = z
  .object({
    event_id: z.number(),
    ticket_category_id: z.number(),
    quantity: z
      .number({
        required_error: "quantity is required",
        invalid_type_error: "quantity must be a number",
      })
      .int("quantity must be a whole number")
      .min(1, "quantity must be at least 1")
      .max(MAX_TICKETS_PER_ORDER, `quantity must be at most ${MAX_TICKETS_PER_ORDER} tickets per order`),
    full_name: fullNameField,
    email: emailField,
    phone: waNumberField, // disimpan ternormalisasi 628xxxxxxxxx
    id_number: nikField,
    birth_date: birthDateField,
    gender: z.enum(["L", "P"], { errorMap: () => ({ message: "gender must be L or P" }) }),
    wa_consent: z.enum(["Ya", "Tidak"], { errorMap: () => ({ message: "wa_consent must be Ya or Tidak" }) }),
    holders: z.array(holderSchema).min(1, "holders is required").max(MAX_TICKETS_PER_ORDER),
    agree_terms: z.literal(true, { errorMap: () => ({ message: "terms must be accepted" }) }),
    agree_data: z.literal(true, { errorMap: () => ({ message: "data processing must be accepted" }) }),
    save_to_profile: z.boolean().optional().default(false),
    // Paket Proteksi Wavy (opsional, harga per tiket di utils/order-fees.ts). protection_package = paket pilihan;
    // `protection: true` tanpa paket (klien lama) = Paket Proteksi Pasti
    protection: z.boolean().optional().default(false),
    protection_package: z
      .enum(PROTECTION_PACKAGES, { errorMap: () => ({ message: "protection_package is not supported" }) })
      .nullable()
      .optional(),
    // kanal Midtrans Snap pilihan customer (enabled_payments saat bayar); kosong = semua kanal
    payment_channel: z
      .enum(PAYMENT_CHANNEL_IDS, { errorMap: () => ({ message: "payment_channel is not supported" }) })
      .optional(),
    // kategori bertipe seat: kursi yang sedang ditahan (POST /concerts/:id/seats/hold); pemegang ke-n = kursi ke-n
    seats: z
      .array(
        z.object({
          section: z.string().regex(/^[A-Za-z0-9-]{1,20}$/, "seat section is invalid"),
          row: z.number().int().min(1).max(200),
          seat: z.number().int().min(1).max(500),
        })
      )
      .max(MAX_TICKETS_PER_ORDER)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.seats && v.seats.length !== v.quantity)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["seats"], message: "one seat is required per ticket" });
    if (v.holders.length !== v.quantity)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["holders"], message: "one holder is required per ticket" });
  });

const isValidDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const profileBirthDate = z
  .string({ required_error: "birth_date is required" })
  .regex(/^\d{4}-\d{2}-\d{2}$/, "birth_date must be YYYY-MM-DD")
  .refine(isValidDate, "birth_date is not a valid date")
  .refine((s) => s >= "1900-01-01", "birth_date must be on or after 1900-01-01")
  .refine((s) => s <= new Date().toISOString().slice(0, 10), "birth_date cannot be in the future");

// hanya hasil upload Cloudinary (POST /me/avatar/sign), bukan URL bebas
const avatarUrlField = z
  .string()
  .trim()
  .max(500, "avatar_url must be at most 500 characters")
  .regex(/^https:\/\/res\.cloudinary\.com\/[^\s]+$/, "avatar_url must be a Cloudinary image URL");

// PATCH /me — dua bentuk:
// 1. langkah "isi nama" setelah OTP: { name } (nama lengkap, dipecah jadi depan/belakang di service)
// 2. halaman Informasi Personal: { first_name, last_name?, phone?, birth_date?, gender?, avatar_url? }
// Field yang tidak dikirim tidak diubah; birth_date/gender/avatar_url boleh null untuk mengosongkan.
export const profileSchema = z
  .object({
    name: z.string().trim().min(2, "name must be at least 2 characters").max(80, "name must be at most 80 characters").optional(),
    first_name: z
      .string()
      .trim()
      .min(1, "first_name is required")
      .max(40, "first_name must be at most 40 characters")
      .optional(),
    last_name: z.string().trim().max(39, "last_name must be at most 39 characters").optional(),
    phone: z
      .string()
      .trim()
      .max(30, "phone must be at most 30 characters")
      .regex(/^[0-9+\-\s]*$/, "phone may only contain digits, +, - and spaces")
      .optional(),
    birth_date: profileBirthDate.nullable().optional(),
    gender: z.enum(["L", "P"], { invalid_type_error: "gender must be L or P" }).nullable().optional(),
    avatar_url: avatarUrlField.nullable().optional(),
  })
  .extend({
    // NIK (aturan sama dengan checkout); "" = hapus dari profil. Respons hanya memuat versi tersamar.
    id_number: z.union([z.literal(""), nikField]).optional(),
  })
  .superRefine((d, ctx) => {
    // simpan per grup di halaman Profil: cukup satu field; nama tidak wajib dikirim ulang
    if (Object.values(d).every((v) => v === undefined))
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "at least one field is required" });
  });

// PATCH /me/preferences — halaman Pengaturan. Field yang tidak dikirim tidak diubah.
export const preferencesSchema = z
  .object({
    notify_wa_orders: z.boolean(),
    notify_wa_reminders: z.boolean(),
    notify_email_orders: z.boolean(),
    notify_email_reminders: z.boolean(),
    theme: z.enum(["light", "dark", "system"]),
    locale: z.enum(["id", "en"]),
    sidebar: z.enum(["panel", "rail"]),
  })
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, { message: "at least one preference is required" });

// Penonaktifan akun (deactivation.service.ts). Email dinormalisasi sama dengan auth.schema.
export const deactivateVerifySchema = z.object({
  email: z.string().trim().toLowerCase().email("email is not valid"),
  code: z.string().regex(/^[0-9]{6}$/, "code must be 6 digits"),
});
export const deactivateSchema = z.object({ confirm_token: z.string().min(1, "confirm_token is required") });

// POST /me/complete-profile — Lengkapi Profil akun baru (mobile). Nama depan, tanggal lahir, nomor telepon
// & dua persetujuan wajib; nama belakang, jenis kelamin, foto & info promo opsional.
// Telepon = format internasional tanpa "+" (kode negara + nomor, 7-15 digit; "+62 812-..." ikut dinormalisasi).
export const completeProfileSchema = z
  .object({
    first_name: z
      .string({ required_error: "first_name is required" })
      .trim()
      .min(1, "first_name is required")
      .max(40, "first_name must be at most 40 characters"),
    last_name: z.string().trim().max(39, "last_name must be at most 39 characters").optional(),
    birth_date: profileBirthDate,
    phone: z
      .string({ required_error: "phone is required" })
      .transform((v) => v.replace(/[\s\-().]/g, "").replace(/^\+/, ""))
      .pipe(z.string().regex(/^[1-9][0-9]{6,14}$/, "phone must be an international number (country code + number)")),
    gender: z.enum(["L", "P"], { invalid_type_error: "gender must be L or P" }).nullable().optional(),
    avatar_url: avatarUrlField.optional(),
    agree_terms: z.literal(true, { errorMap: () => ({ message: "terms must be accepted" }) }),
    agree_data: z.literal(true, { errorMap: () => ({ message: "data processing must be accepted" }) }),
    marketing_opt_in: z.boolean().optional().default(false),
  })
  .strict();
