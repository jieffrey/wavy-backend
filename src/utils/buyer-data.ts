import { z } from "zod";

// Aturan data pemesan / pemegang tiket. Salinan aturan yang sama ada di klien:
//   wavy-next/src/lib/checkout-schema.ts, wavy-mobile/src/lib/validation.ts
// Ubah ketiganya bersamaan.

// versi dokumen yang disetujui di checkout (tanggal "Diperbarui" halaman /terms & /privacy)
export const TERMS_VERSION = "2026-11-28";
export const PRIVACY_VERSION = "2026-11-28";

/** 08xx / 628xx / +628xx (spasi, titik, strip, kurung diabaikan) -> 628xxxxxxxxx. Selain itu dikembalikan apa adanya. */
export function normalizeWaNumber(raw: string): string {
  const s = raw.replace(/[\s().-]/g, "");
  if (s.startsWith("+62")) return `62${s.slice(3)}`;
  if (s.startsWith("0")) return `62${s.slice(1)}`;
  return s;
}

// 628 + 8–11 digit = nomor seluler Indonesia 10–13 digit (format 08xx)
export const WA_NUMBER = /^628\d{8,11}$/;
export const NIK = /^\d{16}$/;

/** 3201234567890001 -> 3201********0001. Dipakai di semua respons API selain prefill checkout. */
export function maskNik(nik: string | null | undefined): string {
  if (!nik) return "";
  if (nik.length <= 8) return "*".repeat(nik.length);
  return `${nik.slice(0, 4)}${"*".repeat(nik.length - 8)}${nik.slice(-4)}`;
}

/** Salinan baris dengan id_number ter-mask (order dari SELECT o.*). */
export const withMaskedNik = <T extends { id_number?: string | null }>(row: T): T =>
  row.id_number === undefined ? row : { ...row, id_number: maskNik(row.id_number) };

export const fullNameField = z
  .string({ required_error: "full name is required" })
  .trim()
  .min(1, "full name is required")
  .max(100, "full name must be at most 100 characters");

export const nikField = z
  .string({ required_error: "NIK is required" })
  .transform((s) => s.replace(/\s/g, ""))
  .pipe(z.string().regex(NIK, "NIK must be exactly 16 digits"));

export const waNumberField = z
  .string({ required_error: "WhatsApp number is required" })
  .transform(normalizeWaNumber)
  .pipe(z.string().regex(WA_NUMBER, "WhatsApp number must be an Indonesian mobile number (08xx, 628xx or +628xx)"));

export const emailField = z.string({ required_error: "email is required" }).trim().email("email is invalid").max(200);

/** YYYY-MM-DD yang benar-benar ada, tidak di masa depan, tahun >= 1900 */
export const birthDateField = z
  .string({ required_error: "birth_date is required" })
  .regex(/^\d{4}-\d{2}-\d{2}$/, "birth_date must be YYYY-MM-DD")
  .refine((v) => {
    const [y, m, d] = v.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return y >= 1900 && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && dt.getTime() <= Date.now();
  }, "birth_date is not a valid date");
