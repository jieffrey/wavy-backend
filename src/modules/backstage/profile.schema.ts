import { z } from "zod";

// Pengaturan Akun EO (profil publik). Nama & nomor ponsel = kolom name & whatsapp yang sudah ada.
export const SLUG_RE = /^(?=.*[a-z])(?!.*--)[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const https = (max: number) => z.union([z.literal(""), z.string().trim().max(max).regex(/^https:\/\//, "must start with https://")]);

export const profileSchema = z.object({
  name: z.string().trim().min(2, "must be at least 2 characters").max(120),
  whatsapp: z.union([z.literal(""), z.string().trim().regex(/^\+?[0-9 -]{8,20}$/, "must be a phone number")]),
  address: z.string().trim().max(300),
  about: z.string().trim().max(1000),
  featured_event_id: z.number().int().positive().nullable(),
  twitter: z.string().trim().transform((v) => v.replace(/^@/, "")).pipe(z.string().regex(/^[A-Za-z0-9_]{0,15}$/, "invalid Twitter username")),
  instagram: z.string().trim().transform((v) => v.replace(/^@/, "")).pipe(z.string().regex(/^[A-Za-z0-9._]{0,30}$/, "invalid Instagram username")),
  facebook_url: z.union([
    z.literal(""),
    z.string().trim().max(300).regex(/^https:\/\/(www\.|m\.|web\.)?(facebook|fb)\.com\/.+/i, "must be a facebook.com link"),
  ]),
});

export const profileImagesSchema = z
  .object({ avatar_url: https(1000).optional(), banner_url: https(1000).optional() })
  .refine((v) => v.avatar_url !== undefined || v.banner_url !== undefined, "send avatar_url or banner_url");

export const slugSchema = z.object({
  slug: z.string().trim().toLowerCase().regex(SLUG_RE, "3-40 characters: lowercase letters, numbers and dashes"),
});

export type ProfileInput = z.output<typeof profileSchema>;
export type ProfileImagesInput = z.output<typeof profileImagesSchema>;
