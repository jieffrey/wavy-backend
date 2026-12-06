import { describe, expect, test } from "bun:test";
import { buyerData, call, createAdmin, createCustomer, createEventWithCategory, holdersFor, orderBody, sql } from "./helpers";
import { maskNik, normalizeWaNumber } from "../src/utils/buyer-data";

async function setup(quota = 10) {
  const ev = await createEventWithCategory({ quota });
  const customer = await createCustomer();
  return { ...ev, customer };
}

const post = (token: string, body: unknown) => call("POST", "/orders", token, body);

describe("validasi data pemesan (sama dengan klien)", () => {
  test("nomor WA 08xx / 628xx / +628xx dinormalisasi ke 628xxxxxxxxx", async () => {
    const { eventId, categoryId, customer } = await setup();
    for (const phone of ["0812-3456-7890", "6281234567890", "+62 812 3456 7890"]) {
      const res = await post(customer.token, { ...orderBody(eventId, categoryId), phone });
      expect(res.status).toBe(201);
      const [row] = await sql<{ phone: string }[]>`SELECT phone FROM orders WHERE id = ${res.body.id}`;
      expect(row.phone).toBe("6281234567890");
    }
  });

  test("nomor WA salah -> 400 VALIDATION_ERROR field phone", async () => {
    const { eventId, categoryId, customer } = await setup();
    for (const phone of ["", "021345678", "08123", "0812345678901234", "81234567890", "08abc4567890"]) {
      const res = await post(customer.token, { ...orderBody(eventId, categoryId), phone });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(res.body.error.field).toBe("phone");
    }
  });

  test("NIK pemesan harus tepat 16 digit", async () => {
    const { eventId, categoryId, customer } = await setup();
    for (const id_number of ["", "320101010101000", "32010101010100011", "32010101010100A1"]) {
      const res = await post(customer.token, { ...orderBody(eventId, categoryId), id_number });
      expect(res.status).toBe(400);
      expect(res.body.error.field).toBe("id_number");
    }
  });

  test("NIK pemegang tiket salah -> field holders.<n>.id_number", async () => {
    const { eventId, categoryId, customer } = await setup();
    const holders = holdersFor(2);
    holders[1].id_number = "123";
    const res = await post(customer.token, { ...orderBody(eventId, categoryId, 2), holders });
    expect(res.status).toBe(400);
    expect(res.body.error.field).toBe("holders.1.id_number");
  });

  test("email tidak valid, nama kosong, tanggal lahir masa depan, gender kosong ditolak", async () => {
    const { eventId, categoryId, customer } = await setup();
    const cases: [Record<string, unknown>, string][] = [
      [{ email: "bukan-email" }, "email"],
      [{ full_name: "   " }, "full_name"],
      [{ birth_date: "2999-01-01" }, "birth_date"],
      [{ birth_date: "2001-02-30" }, "birth_date"],
      [{ gender: null }, "gender"],
    ];
    for (const [patch, field] of cases) {
      const res = await post(customer.token, { ...orderBody(eventId, categoryId), ...patch });
      expect(res.status).toBe(400);
      expect(res.body.error.field).toBe(field);
    }
  });

  test("persetujuan S&K dan pemrosesan data wajib dicentang", async () => {
    const { eventId, categoryId, customer } = await setup();
    const noTerms = await post(customer.token, { ...orderBody(eventId, categoryId), agree_terms: false });
    expect(noTerms.status).toBe(400);
    expect(noTerms.body.error.field).toBe("agree_terms");
    const { agree_data: _omit, ...rest } = orderBody(eventId, categoryId);
    const noData = await post(customer.token, rest);
    expect(noData.status).toBe(400);
    expect(noData.body.error.field).toBe("agree_data");
    const [{ n }] = await sql<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM orders WHERE customer_id = ${customer.id}`;
    expect(n).toBe(0);
  });

  test("jumlah pemegang harus sama dengan jumlah tiket", async () => {
    const { eventId, categoryId, customer } = await setup();
    const res = await post(customer.token, { ...orderBody(eventId, categoryId, 3), holders: holdersFor(2) });
    expect(res.status).toBe(400);
    expect(res.body.error.field).toBe("holders");
  });

  test("normalizeWaNumber & maskNik", () => {
    expect(normalizeWaNumber("+62 (812) 3456-7890")).toBe("6281234567890");
    expect(normalizeWaNumber("081234567890")).toBe("6281234567890");
    expect(maskNik("3201234567890001")).toBe("3201********0001");
    expect(maskNik("")).toBe("");
  });
});

describe("penyimpanan order, pemegang, persetujuan", () => {
  test("pemegang per tiket & persetujuan tersimpan sebagai record; respons tanpa NIK utuh", async () => {
    const { eventId, categoryId, customer } = await setup();
    const res = await post(customer.token, { ...orderBody(eventId, categoryId, 2), wa_consent: "Ya" });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain("3201010101010001");
    expect(res.body.id_number).toBe("3201********0001");
    expect(res.body.holders).toEqual([
      { position: 1, full_name: "Pemegang 1", id_number: "3201********0001" },
      { position: 2, full_name: "Pemegang 2", id_number: "3201********0002" },
    ]);

    const holders = await sql`SELECT position, full_name, id_number FROM order_holders WHERE order_id = ${res.body.id} ORDER BY position`;
    expect(holders.map((h) => h.id_number)).toEqual(["3201010101010001", "3201010101010002"]);
    const consents = await sql<{ consent_type: string; version: string; event_terms_hash: string | null; accepted_at: Date }[]>`
      SELECT consent_type, version, event_terms_hash, accepted_at FROM order_consents WHERE order_id = ${res.body.id} ORDER BY consent_type
    `;
    expect(consents.map((c) => c.consent_type)).toEqual(["data_processing", "terms", "whatsapp"]);
    expect(consents.every((c) => c.version === "2026-11-28" && c.accepted_at instanceof Date)).toBe(true);
    expect(consents.find((c) => c.consent_type === "terms")!.event_terms_hash).toHaveLength(12);
  });

  test("WhatsApp Tidak -> tidak ada record persetujuan whatsapp", async () => {
    const { eventId, categoryId, customer } = await setup();
    const res = await post(customer.token, orderBody(eventId, categoryId));
    const rows = await sql`SELECT consent_type FROM order_consents WHERE order_id = ${res.body.id}`;
    expect(rows.map((r) => r.consent_type).sort()).toEqual(["data_processing", "terms"]);
  });

  test("simpan ke profil -> GET /me/checkout-profile untuk prefill; tanpa opsi profil tidak berubah", async () => {
    const { eventId, categoryId, customer } = await setup();
    await post(customer.token, orderBody(eventId, categoryId));
    const before = await call("GET", "/me/checkout-profile", customer.token);
    expect(before.body.id_number).toBe("");
    await post(customer.token, { ...orderBody(eventId, categoryId), save_to_profile: true });
    const after = await call("GET", "/me/checkout-profile", customer.token);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      name: "Budi Santoso",
      phone: "6281234567890",
      id_number: "3201010101010001",
      birth_date: "2000-05-17",
      gender: "L",
    });
    expect((await call("GET", "/me/checkout-profile")).status).toBe(401);
  });

  test("checkout-profile & profil (migration 003) memakai kolom yang sama: kosong = gender '', simpan ke profil mengisi /me", async () => {
    const { eventId, categoryId, customer } = await setup();
    const empty = await call("GET", "/me/checkout-profile", customer.token);
    expect(empty.body).toMatchObject({ id_number: "", birth_date: null, gender: "" });

    await post(customer.token, { ...orderBody(eventId, categoryId), save_to_profile: true });
    const me = await call("GET", "/me", customer.token);
    expect(me.body).toMatchObject({ name: "Budi Santoso", first_name: "Budi", last_name: "Santoso", birth_date: "2000-05-17", gender: "L" });

    // profil diubah lewat Informasi Personal -> prefill checkout ikut
    await call("PATCH", "/me", customer.token, { first_name: "Budi", last_name: "Santoso", gender: "P", birth_date: "1999-01-02" });
    const after = await call("GET", "/me/checkout-profile", customer.token);
    expect(after.body).toMatchObject({ gender: "P", birth_date: "1999-01-02", id_number: "3201010101010001" });
  });

  test("detail & riwayat order customer menampilkan NIK ter-mask", async () => {
    const { eventId, categoryId, customer } = await setup();
    const created = await post(customer.token, orderBody(eventId, categoryId, 2));
    const detail = await call("GET", `/orders/${created.body.id}`, customer.token);
    const history = await call("GET", "/orders/history", customer.token);
    for (const body of [detail.body, history.body]) expect(JSON.stringify(body)).not.toMatch(/3201010101010\d{3}/);
    expect(detail.body.holders.map((h: any) => h.id_number)).toEqual(["3201********0001", "3201********0002"]);
  });
});

describe("pemegang tiket di e-ticket", () => {
  test("lunas -> tiap tiket membawa nama pemegangnya (NIK ter-mask); transfer -> nama penerima, NIK dikosongkan", async () => {
    const { eventId, categoryId, customer } = await setup();
    const created = await post(customer.token, orderBody(eventId, categoryId, 2));
    expect((await call("POST", `/payments/${created.body.id}/simulate`, customer.token, {})).status).toBe(200);

    const wallet = await call("GET", "/tickets", customer.token);
    expect(wallet.status).toBe(200);
    const mine = wallet.body.filter((t: any) => t.order_id === created.body.id);
    expect(mine.map((t: any) => [t.holder_name, t.holder_id_number])).toEqual([
      ["Pemegang 1", "3201********0001"],
      ["Pemegang 2", "3201********0002"],
    ]);
    expect(JSON.stringify(wallet.body)).not.toMatch(/3201010101010\d{3}/);

    const friend = await createCustomer();
    const [f] = await sql<{ email: string }[]>`UPDATE customers SET name = 'Sari Teman' WHERE id = ${friend.id} RETURNING email`;
    expect((await call("POST", `/tickets/${mine[1].id}/transfer`, customer.token, { to_email: f.email })).status).toBe(200);
    const [moved] = await sql`SELECT holder_name, holder_id_number FROM tickets WHERE id = ${mine[1].id}`;
    expect(moved).toEqual({ holder_name: "Sari Teman", holder_id_number: "" });
  });

  test("Backstage (EO/admin) tidak menerima NIK utuh", async () => {
    const { eventId, categoryId, customer } = await setup();
    const created = await post(customer.token, orderBody(eventId, categoryId));
    const admin = await createAdmin();
    const list = await call("GET", "/backstage/orders", admin.token);
    const one = await call("GET", `/backstage/orders/${created.body.id}`, admin.token);
    expect(list.status).toBe(200);
    expect(one.status).toBe(200);
    for (const body of [list.body, one.body]) expect(JSON.stringify(body)).not.toContain(buyerData.id_number);
    expect(one.body.id_number).toBe("3201********0001");
  });
});
