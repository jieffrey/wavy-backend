import { z } from "zod";

// Daftar bank pencairan (halaman Rekening di backstage EO). Nilai disimpan apa adanya di organizer_bank_accounts.bank_name.
export const BANKS = [
  "BCA",
  "Mandiri",
  "BRI",
  "CIMB Niaga",
  "BNI",
  "CIMB Niaga Syariah",
  "Muamalat",
  "BTN",
  "Danamon",
  "Mega",
  "Sinarmas",
  "Commonwealth",
  "OCBC NISP",
  "Bukopin",
  "BCA Syariah",
  "Citibank",
  "BTPN",
  "DBS Indonesia",
  "Standard Chartered",
  "BII Maybank",
  "PT. Bank Syariah Indonesia Tbk",
  "PT. Bank National Nobu",
  "Permata",
  "PT. Bank Digital BCA",
  "Bank Victoria International",
  "PT. Allo Bank Indonesia",
] as const;

/** Angka saja: spasi, titik, dan strip pada nomor rekening / KTP / NPWP diabaikan. */
export const digitsOnly = (v: string) => v.replace(/[\s.\-/]/g, "");

const personName = (max: number) =>
  z
    .string()
    .trim()
    .min(2, "must be at least 2 characters")
    .max(max, `must be at most ${max} characters`)
    .regex(/^[\p{L}\p{M} .,'-]+$/u, "must contain letters only");

const text = (min: number, max: number) =>
  z.string().trim().min(min, `must be at least ${min} characters`).max(max, `must be at most ${max} characters`);

const accountNumber = z
  .string()
  .transform(digitsOnly)
  .pipe(z.string().regex(/^[0-9]{5,20}$/, "must be 5-20 digits"));

// account_number boleh dikosongkan saat mengubah rekening yang sudah ada (nomor lama dipakai)
export const bankAccountSchema = z.object({
  bank_name: z.enum(BANKS, { errorMap: () => ({ message: "choose a bank from the list" }) }),
  account_holder: personName(100),
  account_number: z.union([z.literal(""), accountNumber]).optional(),
  branch: text(2, 30),
  city: text(2, 60),
});

// ---------- Informasi Legal (multipart/form-data) ----------

export const KTP_RE = /^[0-9]{16}$/;
export const NPWP_RE = /^[0-9]{15,16}$/; // 15 digit (format lama) atau 16 digit (NIK/NPWP baru)
export const NIB_RE = /^[0-9]{13}$/;

const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `must be at most ${max} characters`)
    .optional()
    .transform((v) => (v ? v : undefined));

const optDigits = (re: RegExp, message: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v ? digitsOnly(v) : undefined))
    .refine((v) => v === undefined || re.test(v), message);

export const legalFieldsSchema = z
  .object({
    entity_type: z.enum(["individual", "company"]),
    declaration: z.literal("true", { errorMap: () => ({ message: "the declaration must be accepted" }) }),
    ktp_number: optDigits(KTP_RE, "KTP number must be 16 digits"),
    ktp_name: optText(120),
    ktp_address: optText(300),
    npwp_number: optDigits(NPWP_RE, "NPWP number must be 15 digits"),
    npwp_name: optText(120),
    npwp_address: optText(300),
    deed_number: optText(60),
    deed_name: optText(120),
    deed_address: optText(300),
    nib_number: optDigits(NIB_RE, "NIB must be 13 digits"),
  })
  .superRefine((v, ctx) => {
    const need = (keys: (keyof typeof v)[]) => {
      for (const k of keys) if (!v[k]) ctx.addIssue({ code: "custom", path: [k], message: "is required" });
    };
    if (v.entity_type === "individual") {
      need(["ktp_number", "ktp_name", "ktp_address"]);
      // NPWP opsional, tetapi bila salah satu diisi semuanya wajib
      if (v.npwp_number || v.npwp_name || v.npwp_address) need(["npwp_number", "npwp_name", "npwp_address"]);
    } else {
      need(["npwp_number", "npwp_name", "npwp_address", "deed_number", "deed_name", "deed_address", "nib_number"]);
    }
  });

export const legalReviewSchema = z
  .object({
    decision: z.enum(["verified", "needs_revision"]),
    note: z.string().trim().max(500).optional().default(""),
  })
  .refine((v) => v.decision !== "needs_revision" || v.note.length >= 5, {
    path: ["note"],
    message: "explain what needs to be fixed (min 5 characters)",
  });

export type LegalFields = z.output<typeof legalFieldsSchema>;
export type BankAccountInput = z.output<typeof bankAccountSchema>;
