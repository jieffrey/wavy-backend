import { z } from "zod";

export const MAX_TICKETS_PER_ORDER = 4;

export const createOrderSchema = z.object({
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
  full_name: z.string().trim().max(200).optional().default(""),
  email: z.string().trim().max(200).optional().default(""),
  phone: z.string().trim().max(30).optional().default(""),
  id_number: z.string().trim().max(50).optional().default(""),
  birth_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "birth_date must be YYYY-MM-DD").optional().nullable(),
  gender: z.enum(["L", "P"]).optional().nullable(),
  wa_consent: z.enum(["Ya", "Tidak"]).optional().nullable(),
});

const isValidDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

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
    birth_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "birth_date must be YYYY-MM-DD")
      .refine(isValidDate, "birth_date is not a valid date")
      .refine((s) => s >= "1900-01-01", "birth_date must be on or after 1900-01-01")
      .refine((s) => s <= new Date().toISOString().slice(0, 10), "birth_date cannot be in the future")
      .nullable()
      .optional(),
    gender: z.enum(["L", "P"], { invalid_type_error: "gender must be L or P" }).nullable().optional(),
    // hanya hasil upload Cloudinary (POST /me/avatar/sign), bukan URL bebas
    avatar_url: z
      .string()
      .trim()
      .max(500, "avatar_url must be at most 500 characters")
      .regex(/^https:\/\/res\.cloudinary\.com\/[^\s]+$/, "avatar_url must be a Cloudinary image URL")
      .nullable()
      .optional(),
  })
  .superRefine((d, ctx) => {
    if (d.name === undefined && d.first_name === undefined)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "name or first_name is required" });
  });
