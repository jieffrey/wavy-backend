import { z } from "zod";

const email = z.string().trim().toLowerCase().email();
// bcrypt hanya membaca 72 byte pertama
export const password = z.string().min(8, "must be at least 8 characters").max(72, "must be at most 72 characters");
const phone = z.string().trim().regex(/^\+?[0-9 -]{8,20}$/, "must be a phone number");
const link = z.union([z.literal(""), z.string().trim().url().max(300)]);

export const organizerRegisterSchema = z.object({
  organizer_name: z.string().trim().min(2, "must be at least 2 characters").max(120),
  email,
  password,
  whatsapp: phone,
  event_types: z.string().trim().min(1, "must not be empty").max(300),
  social_link: link.optional(),
});

export const organizerVerifySchema = z.object({ email, code: z.string().regex(/^[0-9]{6}$/, "code must be 6 digits") });
export const organizerResendSchema = z.object({ email });

export const backstageLoginSchema = z.object({
  role: z.enum(["admin", "organizer"]),
  email: z.string().trim().email(),
  password: z.string().min(1),
});

export const updateAccountSchema = z.object({
  name: z.string().trim().min(2, "must be at least 2 characters").max(120),
  // khusus EO; diabaikan untuk admin
  whatsapp: phone.optional(),
  event_types: z.string().trim().max(300).optional(),
  social_link: link.optional(),
});

export const changePasswordSchema = z.object({ current_password: z.string().min(1), new_password: password });
