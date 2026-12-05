import type { Sql, TransactionSql } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { BackstageActor } from "../../middleware/auth.middleware";
import type { BankAccountInput, LegalFields } from "./finance.schema";

// Rekening pencairan & Informasi Legal EO (halaman Rekening / Informasi Legal di backstage).
// Semua data di-scope ke actor.organizerId; admin hanya membaca/meninjau lewat fungsi *ForAdmin.

export type DocKind = "ktp" | "npwp" | "deed" | "nib";
export const DOC_KINDS: DocKind[] = ["ktp", "npwp", "deed", "nib"];
export const MAX_DOC_BYTES = 2 * 1024 * 1024;
type DocMime = "application/pdf" | "image/jpeg" | "image/png";

const organizerOnly = (actor: BackstageActor): Result<number> =>
  actor.role === "organizer" ? ok(actor.organizerId) : fail(403, "only event creators manage bank accounts and legal documents", "FORBIDDEN");

// ---------------------------------------------------------------------------
// Rekening
// ---------------------------------------------------------------------------

type BankRow = {
  bank_name: string;
  account_holder: string;
  account_number: string;
  branch: string;
  city: string;
  updated_at: Date;
};

/** Nomor rekening tidak pernah dikirim utuh ke klien: hanya 4 digit terakhir. */
const publicBank = (r: BankRow) => ({
  bank_name: r.bank_name,
  account_holder: r.account_holder,
  account_number_last4: r.account_number.slice(-4),
  branch: r.branch,
  city: r.city,
  updated_at: r.updated_at,
});
export type PublicBankAccount = ReturnType<typeof publicBank>;

export const financeService = {
  async getBankAccount(actor: BackstageActor): Promise<Result<PublicBankAccount | null>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    const [row] = await sql<BankRow[]>`
      SELECT bank_name, account_holder, account_number, branch, city, updated_at
      FROM organizer_bank_accounts WHERE organizer_id = ${owner.data}
    `;
    return ok(row ? publicBank(row) : null);
  },

  async saveBankAccount(actor: BackstageActor, input: BankAccountInput): Promise<Result<PublicBankAccount>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    const number = input.account_number || null;
    if (number) {
      const [row] = await sql<BankRow[]>`
        INSERT INTO organizer_bank_accounts (organizer_id, bank_name, account_holder, account_number, branch, city)
        VALUES (${owner.data}, ${input.bank_name}, ${input.account_holder}, ${number}, ${input.branch}, ${input.city})
        ON CONFLICT (organizer_id) DO UPDATE SET
          bank_name = EXCLUDED.bank_name, account_holder = EXCLUDED.account_holder,
          account_number = EXCLUDED.account_number, branch = EXCLUDED.branch, city = EXCLUDED.city, updated_at = now()
        RETURNING bank_name, account_holder, account_number, branch, city, updated_at
      `;
      return ok(publicBank(row));
    }
    // tanpa nomor baru: hanya boleh mengubah rekening yang sudah ada
    const [row] = await sql<BankRow[]>`
      UPDATE organizer_bank_accounts SET
        bank_name = ${input.bank_name}, account_holder = ${input.account_holder},
        branch = ${input.branch}, city = ${input.city}, updated_at = now()
      WHERE organizer_id = ${owner.data}
      RETURNING bank_name, account_holder, account_number, branch, city, updated_at
    `;
    if (!row)
      return fail(400, "account_number: is required", "VALIDATION_ERROR", { field: "account_number" });
    return ok(publicBank(row));
  },

  // -------------------------------------------------------------------------
  // Informasi Legal
  // -------------------------------------------------------------------------

  async getLegal(actor: BackstageActor) {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    return ok(await loadLegal(owner.data));
  },

  /**
   * Kirim (atau kirim ulang setelah "Perlu Perbaikan") informasi legal + dokumen.
   * Status selalu jadi `pending`; hanya admin yang bisa memverifikasi.
   * Saat status pending/verified, pengajuan terkunci (ubah lewat tim Wavy).
   */
  async submitLegal(actor: BackstageActor, fields: LegalFields, files: Partial<Record<DocKind, UploadedDoc>>) {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    const organizerId = owner.data;

    const isIndividual = fields.entity_type === "individual";
    const allowed: DocKind[] = isIndividual ? ["ktp", "npwp"] : ["npwp", "deed", "nib"];
    for (const k of DOC_KINDS)
      if (files[k] && !allowed.includes(k))
        return fail(400, `${k}_file: is not used for this entity type`, "VALIDATION_ERROR", { field: `${k}_file` });
    // NPWP individu opsional: diunggah tanpa nomor NPWP ditolak
    if (isIndividual && files.npwp && !fields.npwp_number)
      return fail(400, "npwp_number: is required when an NPWP document is uploaded", "VALIDATION_ERROR", { field: "npwp_number" });
    const required: DocKind[] = isIndividual ? (fields.npwp_number ? ["ktp", "npwp"] : ["ktp"]) : ["npwp", "deed", "nib"];
    // dokumen yang tidak dipakai lagi (mis. pindah Individu -> Badan Hukum, atau NPWP individu dikosongkan) dihapus
    const unused = DOC_KINDS.filter((k) => !required.includes(k));

    return sql.begin(async (tx) => {
      const [saved] = await tx<{ organizer_id: number }[]>`
        INSERT INTO organizer_legal (
          organizer_id, entity_type, status,
          ktp_number, ktp_name, ktp_address, npwp_number, npwp_name, npwp_address,
          deed_number, deed_name, deed_address, nib_number, review_note, declared_at, submitted_at, reviewed_at, reviewed_by
        ) VALUES (
          ${organizerId}, ${fields.entity_type}, 'pending',
          ${isIndividual ? fields.ktp_number! : null}, ${isIndividual ? fields.ktp_name! : null}, ${isIndividual ? fields.ktp_address! : null},
          ${fields.npwp_number ?? null}, ${fields.npwp_name ?? null}, ${fields.npwp_address ?? null},
          ${isIndividual ? null : fields.deed_number!}, ${isIndividual ? null : fields.deed_name!}, ${isIndividual ? null : fields.deed_address!},
          ${isIndividual ? null : fields.nib_number!}, '', now(), now(), NULL, NULL
        )
        ON CONFLICT (organizer_id) DO UPDATE SET
          entity_type = EXCLUDED.entity_type, status = 'pending',
          ktp_number = EXCLUDED.ktp_number, ktp_name = EXCLUDED.ktp_name, ktp_address = EXCLUDED.ktp_address,
          npwp_number = EXCLUDED.npwp_number, npwp_name = EXCLUDED.npwp_name, npwp_address = EXCLUDED.npwp_address,
          deed_number = EXCLUDED.deed_number, deed_name = EXCLUDED.deed_name, deed_address = EXCLUDED.deed_address,
          nib_number = EXCLUDED.nib_number, review_note = '', declared_at = now(), submitted_at = now(),
          reviewed_at = NULL, reviewed_by = NULL
        WHERE organizer_legal.status = 'needs_revision'
        RETURNING organizer_id
      `;
      if (!saved)
        return fail(409, "documents are under review or already verified; contact the Wavy team to change them", "LEGAL_LOCKED");

      for (const kind of DOC_KINDS) {
        const f = files[kind];
        if (f)
          await tx`
            INSERT INTO organizer_legal_documents (organizer_id, kind, file_name, mime_type, size_bytes, content)
            VALUES (${organizerId}, ${kind}, ${f.fileName}, ${f.mime}, ${f.bytes.byteLength}, ${f.bytes})
            ON CONFLICT (organizer_id, kind) DO UPDATE SET
              file_name = EXCLUDED.file_name, mime_type = EXCLUDED.mime_type,
              size_bytes = EXCLUDED.size_bytes, content = EXCLUDED.content, uploaded_at = now()
          `;
      }
      if (unused.length) await tx`DELETE FROM organizer_legal_documents WHERE organizer_id = ${organizerId} AND kind IN ${tx(unused)}`;

      // dokumen wajib: baru diunggah atau sudah tersimpan dari pengajuan sebelumnya (kirim ulang)
      const have = await tx<{ kind: DocKind }[]>`SELECT kind FROM organizer_legal_documents WHERE organizer_id = ${organizerId}`;
      const missing = required.filter((k) => !have.some((h) => h.kind === k));
      if (missing.length) {
        // batalkan seluruh transaksi
        throw new MissingDocs(missing);
      }
      return ok(await loadLegal(organizerId, tx));
    }).catch((err) => {
      if (err instanceof MissingDocs)
        return fail(400, `${err.kinds[0]}_file: document is required`, "VALIDATION_ERROR", { field: `${err.kinds[0]}_file`, missing: err.kinds });
      throw err;
    });
  },

  async getDocument(actor: BackstageActor, kind: DocKind) {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    return loadDocument(owner.data, kind);
  },

  // ---------- admin ----------

  async legalForAdmin(organizerId: number) {
    const [o] = await sql<{ id: number }[]>`SELECT id FROM organizers WHERE id = ${organizerId} AND NOT is_official`;
    if (!o) return fail(404, "organizer not found");
    return ok(await loadLegal(organizerId));
  },

  documentForAdmin: (organizerId: number, kind: DocKind) => loadDocument(organizerId, kind),

  async reviewLegal(adminId: number, organizerId: number, decision: "verified" | "needs_revision", note: string) {
    const [row] = await sql<{ organizer_id: number }[]>`
      UPDATE organizer_legal
      SET status = ${decision}, review_note = ${decision === "verified" ? "" : note}, reviewed_at = now(), reviewed_by = ${adminId}
      WHERE organizer_id = ${organizerId} AND status = 'pending'
      RETURNING organizer_id
    `;
    if (!row) return fail(409, "there is no submission waiting for verification", "LEGAL_NOT_PENDING");
    return ok(await loadLegal(organizerId));
  },
};

class MissingDocs extends Error {
  constructor(public kinds: DocKind[]) {
    super("missing documents");
  }
}

export type UploadedDoc = { fileName: string; mime: DocMime; bytes: Uint8Array };

/** Jenis file dari isi (magic bytes), bukan dari nama/Content-Type kiriman klien. */
export function sniffMime(b: Uint8Array): DocMime | null {
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "application/pdf"; // %PDF-
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
    return "image/png";
  return null;
}

/** Validasi satu file unggahan: ukuran ≤ 2 MB dan PDF/JPG/PNG sungguhan. */
export async function readDoc(kind: DocKind, file: File): Promise<Result<UploadedDoc>> {
  const field = `${kind}_file`;
  if (file.size === 0) return fail(400, `${field}: file is empty`, "INVALID_FILE", { field });
  if (file.size > MAX_DOC_BYTES) return fail(400, `${field}: file must be at most 2 MB`, "INVALID_FILE", { field });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffMime(bytes);
  if (!mime) return fail(400, `${field}: only PDF, JPG, or PNG files are allowed`, "INVALID_FILE", { field });
  const fileName = (file.name || `${kind}`).replace(/[^\p{L}\p{N} ._()-]/gu, "_").slice(0, 200) || kind;
  return ok({ fileName, mime, bytes });
}

type LegalRow = {
  entity_type: "individual" | "company";
  status: "pending" | "verified" | "needs_revision";
  ktp_number: string | null;
  ktp_name: string | null;
  ktp_address: string | null;
  npwp_number: string | null;
  npwp_name: string | null;
  npwp_address: string | null;
  deed_number: string | null;
  deed_name: string | null;
  deed_address: string | null;
  nib_number: string | null;
  review_note: string;
  submitted_at: Date;
  reviewed_at: Date | null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- sama dengan src/db/migrate.ts
async function loadLegal(organizerId: number, db: Sql<any> | TransactionSql<any> = sql) {
  const [row] = await db<LegalRow[]>`
    SELECT entity_type, status, ktp_number, ktp_name, ktp_address, npwp_number, npwp_name, npwp_address,
           deed_number, deed_name, deed_address, nib_number, review_note, submitted_at, reviewed_at
    FROM organizer_legal WHERE organizer_id = ${organizerId}
  `;
  const documents = await db<{ kind: DocKind; file_name: string; mime_type: string; size_bytes: number; uploaded_at: Date }[]>`
    SELECT kind, file_name, mime_type, size_bytes, uploaded_at
    FROM organizer_legal_documents WHERE organizer_id = ${organizerId} ORDER BY kind
  `;
  if (!row) return { status: "unverified" as const, entity_type: null, fields: null, review_note: "", submitted_at: null, reviewed_at: null, documents: [] };
  const { entity_type, status, review_note, submitted_at, reviewed_at, ...fields } = row;
  return { status, entity_type, fields, review_note, submitted_at, reviewed_at, documents: [...documents] };
}

async function loadDocument(organizerId: number, kind: DocKind) {
  const [doc] = await sql<{ file_name: string; mime_type: string; content: Uint8Array }[]>`
    SELECT file_name, mime_type, content FROM organizer_legal_documents WHERE organizer_id = ${organizerId} AND kind = ${kind}
  `;
  return doc ? ok(doc) : fail(404, "document not found");
}
