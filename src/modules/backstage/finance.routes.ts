import { Hono, type Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { fail, respond, validBody, type Result } from "../../types/result";
import { zv } from "../../utils/validate";
import { bankAccountSchema, legalFieldsSchema } from "./finance.schema";
import { DOC_KINDS, MAX_DOC_BYTES, financeService, readDoc, type DocKind, type UploadedDoc } from "./finance.service";

// Dipasang di router backstage (sudah lewat backstageAuth). Hanya EO; admin -> 403.
//   GET  /api/v1/backstage/bank-account          rekening pencairan (nomor disamarkan)
//   PUT  /api/v1/backstage/bank-account          simpan / ubah rekening
//   GET  /api/v1/backstage/legal                 status + data informasi legal
//   POST /api/v1/backstage/legal                 kirim dokumen (multipart/form-data) -> status pending
//   GET  /api/v1/backstage/legal/documents/:kind unduh dokumen milik sendiri
const financeRoutes = new Hono<AppEnv>();

financeRoutes.get("/bank-account", async (c) => respond(c)(await financeService.getBankAccount(c.get("actor"))));
financeRoutes.put("/bank-account", zv(bankAccountSchema), async (c) =>
  respond(c)(await financeService.saveBankAccount(c.get("actor"), validBody<z.output<typeof bankAccountSchema>>(c)))
);

financeRoutes.get("/legal", async (c) => respond(c)(await financeService.getLegal(c.get("actor"))));

// 4 file x 2 MB + teks; batas kasar sebelum body dibaca
const MAX_BODY = DOC_KINDS.length * MAX_DOC_BYTES + 64 * 1024;

financeRoutes.post("/legal", async (c) => {
  if (c.get("actor").role !== "organizer") return respond(c)(fail(403, "only event creators submit legal documents", "FORBIDDEN"));
  if (!(c.req.header("Content-Type") ?? "").startsWith("multipart/form-data"))
    return respond(c)(fail(415, "send multipart/form-data", "VALIDATION_ERROR"));
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_BODY) return respond(c)(fail(413, "upload is too large", "INVALID_FILE"));

  let form: Record<string, string | File>;
  try {
    form = await c.req.parseBody();
  } catch {
    return respond(c)(fail(400, "invalid form data", "VALIDATION_ERROR"));
  }

  const text: Record<string, string> = {};
  for (const [k, v] of Object.entries(form)) if (typeof v === "string") text[k] = v;
  const parsed = legalFieldsSchema.safeParse(text);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first?.path.join(".") || undefined;
    return respond(c)(fail(400, field ? `${field}: ${first.message}` : "invalid form data", "VALIDATION_ERROR", field ? { field } : undefined));
  }

  const files: Partial<Record<DocKind, UploadedDoc>> = {};
  for (const kind of DOC_KINDS) {
    const f = form[`${kind}_file`];
    if (f instanceof File) {
      const doc = await readDoc(kind, f);
      if (!doc.ok) return respond(c)(doc);
      files[kind] = doc.data;
    }
  }
  return respond(c)(await financeService.submitLegal(c.get("actor"), parsed.data, files), 201);
});

const isKind = (v: string): v is DocKind => (DOC_KINDS as string[]).includes(v);

/** Dokumen sensitif: dikirim sebagai lampiran, tidak di-cache, dan tidak boleh ditebak jenisnya oleh browser. */
export function sendDocument(c: Context<AppEnv>, r: Result<{ file_name: string; mime_type: string; content: Uint8Array }>) {
  if (!r.ok) return respond(c)(r);
  const { file_name, mime_type, content } = r.data;
  return new Response(new Uint8Array(content), {
    headers: {
      "Content-Type": mime_type,
      "Content-Length": String(content.byteLength),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file_name)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

financeRoutes.get("/legal/documents/:kind", async (c) => {
  const kind = c.req.param("kind");
  if (!isKind(kind)) return respond(c)(fail(404, "document not found"));
  return sendDocument(c, await financeService.getDocument(c.get("actor"), kind));
});

export { isKind as isDocKind };
export default financeRoutes;
