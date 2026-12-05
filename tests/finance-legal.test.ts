import { describe, expect, test } from "bun:test";
import { signBackstage } from "../src/middleware/auth.middleware";
import server from "../src/index";
import { call, createAdmin, sql } from "./helpers";

// Rekening & Informasi Legal EO (migration 004): data per EO, nomor rekening disamarkan,
// dokumen privat (bytea) dengan validasi isi file, status hanya bisa diverifikasi admin.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function createOrganizer() {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES (${`EO ${uniq()}`}, ${`eo-${uniq()}@test.local`}, 'x', 'active', now()) RETURNING id
  `;
  return { id: o.id, token: signBackstage("organizer", o.id) };
}

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

async function submit(token: string, fields: Record<string, string>, files: Record<string, Uint8Array<ArrayBuffer> | string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const [k, v] of Object.entries(files)) form.set(k, new File([v], `${k}.pdf`));
  const res = await server.fetch(
    new Request("http://wavy.test/api/v1/backstage/legal", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form })
  );
  return { status: res.status, body: (await res.json()) as any };
}

const individual = {
  entity_type: "individual",
  declaration: "true",
  ktp_number: "3201.1234.5678.9012",
  ktp_name: "Budi Santoso",
  ktp_address: "Jl. Kaliurang 5, Yogyakarta",
};

describe("Rekening EO", () => {
  test("belum ada -> null; simpan; nomor hanya 4 digit terakhir; ubah tanpa nomor baru", async () => {
    const eo = await createOrganizer();
    expect((await call("GET", "/backstage/bank-account", eo.token)).body).toBeNull();

    const body = { bank_name: "BCA", account_holder: "Budi Santoso", account_number: "123-456 7890", branch: "KCP Kaliurang", city: "Yogyakarta" };
    const saved = await call("PUT", "/backstage/bank-account", eo.token, body);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ bank_name: "BCA", account_number_last4: "7890" });
    expect(JSON.stringify(saved.body)).not.toContain("1234567890");
    const [row] = await sql`SELECT account_number FROM organizer_bank_accounts WHERE organizer_id = ${eo.id}`;
    expect(row.account_number).toBe("1234567890");

    const edited = await call("PUT", "/backstage/bank-account", eo.token, { ...body, account_number: "", city: "Sleman" });
    expect(edited.body).toMatchObject({ city: "Sleman", account_number_last4: "7890" });
  });

  test("validasi: bank di luar daftar, nomor bukan angka, cabang > 30 karakter; rekening baru wajib nomor", async () => {
    const eo = await createOrganizer();
    const base = { bank_name: "Mandiri", account_holder: "Sari", account_number: "1234567", branch: "Cabang", city: "Bandung" };
    expect((await call("PUT", "/backstage/bank-account", eo.token, { ...base, bank_name: "Bank Fiktif" })).status).toBe(400);
    expect((await call("PUT", "/backstage/bank-account", eo.token, { ...base, account_number: "12ab" })).status).toBe(400);
    expect((await call("PUT", "/backstage/bank-account", eo.token, { ...base, branch: "x".repeat(31) })).status).toBe(400);
    const noNumber = await call("PUT", "/backstage/bank-account", eo.token, { ...base, account_number: "" });
    expect(noNumber.status).toBe(400);
    expect(noNumber.body.error.field).toBe("account_number");
  });

  test("admin tidak punya rekening EO (403)", async () => {
    const admin = await createAdmin();
    expect((await call("GET", "/backstage/bank-account", admin.token)).status).toBe(403);
  });
});

describe("Informasi Legal EO", () => {
  test("alur individu: belum -> kirim -> pending (terkunci) -> admin minta perbaikan -> kirim ulang -> verified", async () => {
    const eo = await createOrganizer();
    const admin = await createAdmin();
    expect((await call("GET", "/backstage/legal", eo.token)).body).toMatchObject({ status: "unverified", documents: [] });

    // tanpa centang pernyataan / tanpa file KTP ditolak
    expect((await submit(eo.token, { ...individual, declaration: "false" }, { ktp_file: PDF })).status).toBe(400);
    const noFile = await submit(eo.token, individual);
    expect(noFile.status).toBe(400);
    expect(noFile.body.error.field).toBe("ktp_file");
    expect((await call("GET", "/backstage/legal", eo.token)).body.status).toBe("unverified");

    const sent = await submit(eo.token, individual, { ktp_file: PDF });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ status: "pending", entity_type: "individual", fields: { ktp_number: "3201123456789012" } });
    expect(sent.body.documents.map((d: { kind: string }) => d.kind)).toEqual(["ktp"]);

    // terkunci saat menunggu verifikasi
    const again = await submit(eo.token, individual, { ktp_file: PDF });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("LEGAL_LOCKED");

    // dokumen hanya untuk pemilik & admin, sebagai lampiran
    const dl = await server.fetch(
      new Request("http://wavy.test/api/v1/backstage/legal/documents/ktp", { headers: { Authorization: `Bearer ${eo.token}` } })
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("Content-Type")).toBe("application/pdf");
    expect(dl.headers.get("Content-Disposition")).toContain("attachment");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);
    const other = await createOrganizer();
    expect((await call("GET", "/backstage/legal/documents/ktp", other.token)).status).toBe(404);

    const revise = await call("POST", `/admin/organizers/${eo.id}/legal/review`, admin.token, { decision: "needs_revision", note: "Foto KTP buram" });
    expect(revise.body).toMatchObject({ status: "needs_revision", review_note: "Foto KTP buram" });

    // kirim ulang: file KTP lama dipakai, tambah NPWP (opsional) lengkap
    const resent = await submit(
      eo.token,
      { ...individual, npwp_number: "01.234.567.8-901.000", npwp_name: "Budi Santoso", npwp_address: "Yogyakarta" },
      { npwp_file: PNG }
    );
    expect(resent.status).toBe(201);
    expect(resent.body.status).toBe("pending");
    expect(resent.body.documents.map((d: { kind: string }) => d.kind)).toEqual(["ktp", "npwp"]);

    const verified = await call("POST", `/admin/organizers/${eo.id}/legal/review`, admin.token, { decision: "verified" });
    expect(verified.body.status).toBe("verified");
    expect((await call("POST", `/admin/organizers/${eo.id}/legal/review`, admin.token, { decision: "verified" })).status).toBe(409);
  });

  test("badan hukum wajib NPWP, Anggaran Dasar, NIB; file palsu & format NIB salah ditolak", async () => {
    const eo = await createOrganizer();
    const company = {
      entity_type: "company",
      declaration: "true",
      npwp_number: "012345678901000",
      npwp_name: "PT Wavy Musik",
      npwp_address: "Jakarta",
      deed_number: "AHU-0012345",
      deed_name: "PT Wavy Musik",
      deed_address: "Jakarta",
      nib_number: "1234567890123",
    };
    expect((await submit(eo.token, { ...company, nib_number: "123" }, { npwp_file: PDF, deed_file: PDF, nib_file: PDF })).status).toBe(400);
    const fake = await submit(eo.token, company, { npwp_file: "not a pdf", deed_file: PDF, nib_file: PDF });
    expect(fake.status).toBe(400);
    expect(fake.body.error.code).toBe("INVALID_FILE");
    const missing = await submit(eo.token, company, { npwp_file: PDF, deed_file: PDF });
    expect(missing.body.error.field).toBe("nib_file");
    // KTP bukan dokumen badan hukum
    expect((await submit(eo.token, company, { npwp_file: PDF, deed_file: PDF, nib_file: PDF, ktp_file: PDF })).status).toBe(400);

    const ok = await submit(eo.token, company, { npwp_file: PDF, deed_file: PNG, nib_file: PDF });
    expect(ok.status).toBe(201);
    expect(ok.body.documents.map((d: { kind: string }) => d.kind)).toEqual(["deed", "nib", "npwp"]);
  });

  test("admin tidak bisa mengirim; EO tidak bisa meninjau", async () => {
    const admin = await createAdmin();
    const eo = await createOrganizer();
    expect((await submit(admin.token, individual, { ktp_file: PDF })).status).toBe(403);
    expect((await call("POST", `/admin/organizers/${eo.id}/legal/review`, eo.token, { decision: "verified" })).status).toBe(403);
  });
});
