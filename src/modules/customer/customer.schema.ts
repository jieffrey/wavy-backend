import { z } from "zod";
import { birthDateField, emailField, fullNameField, nikField, waNumberField } from "../../utils/buyer-data";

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
  })
  .superRefine((v, ctx) => {
    if (v.holders.length !== v.quantity)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["holders"], message: "one holder is required per ticket" });
  });

// PATCH /me: nama wajib (langkah "isi nama" setelah OTP untuk akun baru), telepon opsional.
export const profileSchema = z.object({
  name: z.string().trim().min(2, "name must be at least 2 characters").max(80, "name must be at most 80 characters"),
  phone: z
    .string()
    .trim()
    .max(30, "phone must be at most 30 characters")
    .regex(/^[0-9+\-\s]*$/, "phone may only contain digits, +, - and spaces")
    .optional(),
});
