import { describe, expect, mock, test } from "bun:test";

// OTP tidak dikirim ke SMTP sungguhan saat test
// (fungsi email lain tetap yang asli, supaya file test lain yang memakai mailer.send tidak ikut rusak)
const sentTo: string[] = [];
const realEmail = await import("../src/utils/email");
mock.module("../src/utils/email", () => ({
  ...realEmail,
  sendOtpEmail: async (to: string) => {
    sentTo.push(to);
  },
}));

const { call, createCustomer, createEventWithCategory, orderBody, sql } = await import("./helpers");

const uniqEmail = () => `otp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function login(email: string) {
  expect((await call("POST", "/auth/send-otp", undefined, { email })).status).toBe(200);
  const [otp] = await sql<{ code: string }[]>`
    SELECT code FROM otp_codes WHERE email = ${email.trim().toLowerCase()} ORDER BY created_at DESC LIMIT 1
  `;
  return call("POST", "/auth/verify-otp", undefined, { email, code: otp.code });
}

describe("satu alur masuk/daftar: email -> OTP -> isi nama", () => {
  test("email baru: akun dibuat tanpa nama, needs_name true; PATCH /me mengisi nama -> needs_name false", async () => {
    const email = uniqEmail();
    const verify = await login(email);
    expect(verify.status).toBe(200);
    expect(sentTo).toContain(email);
    expect(verify.body).toMatchObject({ needs_name: true, customer: { name: null, email } });
    const token = verify.body.access_token;

    const me = await call("GET", "/me", token);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email, name: null, phone: "", needs_name: true });

    const saved = await call("PATCH", "/me", token, { name: "  Budi Santoso ", phone: "+62 812-3333" });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ name: "Budi Santoso", phone: "+62 812-3333", needs_name: false });

    // login berikutnya tidak meminta nama lagi
    const again = await login(email);
    expect(again.body).toMatchObject({ needs_name: false, customer: { name: "Budi Santoso" } });
  });

  test("email dinormalisasi: huruf besar & spasi tetap satu akun", async () => {
    const email = uniqEmail();
    await login(email);
    const upper = await login(`  ${email.toUpperCase()} `);
    expect(upper.status).toBe(200);
    const rows = await sql`SELECT id FROM customers WHERE email = ${email}`;
    expect(rows).toHaveLength(1);
  });

  test("PATCH /me: validasi per field, telepon opsional dipertahankan", async () => {
    const verify = await login(uniqEmail());
    const token = verify.body.access_token;
    const short = await call("PATCH", "/me", token, { name: "A" });
    expect(short.status).toBe(400);
    expect(short.body.error).toMatchObject({ code: "VALIDATION_ERROR", field: "name" });
    const badPhone = await call("PATCH", "/me", token, { name: "Sari", phone: "abc" });
    expect(badPhone.body.error).toMatchObject({ code: "VALIDATION_ERROR", field: "phone" });

    await call("PATCH", "/me", token, { name: "Sari", phone: "0812" });
    const keep = await call("PATCH", "/me", token, { name: "Sari Dewi" });
    expect(keep.body).toMatchObject({ name: "Sari Dewi", phone: "0812" });
  });

  test("PATCH /me { name }: nama lengkap dipecah jadi nama depan & belakang", async () => {
    const token = (await login(uniqEmail())).body.access_token;
    const saved = await call("PATCH", "/me", token, { name: "Budi  Santoso Putra" });
    expect(saved.body).toMatchObject({ first_name: "Budi", last_name: "Santoso Putra" });
    const single = await call("PATCH", "/me", token, { name: "Sari" });
    expect(single.body).toMatchObject({ name: "Sari", first_name: "Sari", last_name: null });
  });

  test("Informasi Personal: simpan depan/belakang, telepon, tanggal lahir, jenis kelamin, foto; GET mengembalikan yang sama", async () => {
    const token = (await login(uniqEmail())).body.access_token;
    const form = {
      first_name: " Kalsah ",
      last_name: "Al Kautsar",
      phone: "+62 81234567890",
      birth_date: "2004-02-29",
      gender: "L",
      avatar_url: "https://res.cloudinary.com/demo/image/upload/v1/wavy/customers/a.jpg",
    };
    const saved = await call("PATCH", "/me", token, form);
    expect(saved.status).toBe(200);
    const expected = { ...form, first_name: "Kalsah", name: "Kalsah Al Kautsar", needs_name: false };
    expect(saved.body).toMatchObject(expected);
    expect((await call("GET", "/me", token)).body).toMatchObject(expected);

    // field yang tidak dikirim dipertahankan; null mengosongkan
    const partial = await call("PATCH", "/me", token, { first_name: "Kalsah", last_name: "", gender: null });
    expect(partial.body).toMatchObject({
      name: "Kalsah",
      last_name: null,
      gender: null,
      phone: form.phone,
      birth_date: form.birth_date,
      avatar_url: form.avatar_url,
    });
  });

  test("GET /me: tanggal lahir & jenis kelamin kosong diambil dari pesanan terakhir; nilai profil tetap diutamakan", async () => {
    const { createCustomer, createEventWithCategory, insertPendingOrder } = await import("./helpers");
    const customer = await createCustomer();
    const ev = await createEventWithCategory();
    const older = await insertPendingOrder(customer.id, ev.eventId, ev.categoryId, 1, 10);
    const newer = await insertPendingOrder(customer.id, ev.eventId, ev.categoryId, 1, 10);
    await sql`UPDATE orders SET birth_date = '1990-01-01', gender = 'P', created_at = now() - interval '1 day' WHERE id = ${older}`;
    await sql`UPDATE orders SET birth_date = '2002-07-17', gender = 'L' WHERE id = ${newer}`;
    // pesanan tanpa data (gender '' default) tidak menimpa
    await insertPendingOrder(customer.id, ev.eventId, ev.categoryId, 1, 10);

    const me = await call("GET", "/me", customer.token);
    expect(me.body).toMatchObject({ birth_date: "2002-07-17", gender: "L" });

    await call("PATCH", "/me", customer.token, { first_name: "Rina", birth_date: "1995-05-05", gender: "P" });
    expect((await call("GET", "/me", customer.token)).body).toMatchObject({ birth_date: "1995-05-05", gender: "P" });
  });

  test("Informasi Personal: validasi per field", async () => {
    const token = (await login(uniqEmail())).body.access_token;
    const bad = async (body: object, field: string) => {
      const res = await call("PATCH", "/me", token, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: "VALIDATION_ERROR", field });
    };
    await bad({}, "name");
    await bad({ first_name: "" }, "first_name");
    await bad({ first_name: "A", birth_date: "2004-02-30" }, "birth_date");
    await bad({ first_name: "A", birth_date: "3000-01-01" }, "birth_date");
    await bad({ first_name: "A", birth_date: "1899-12-31" }, "birth_date");
    await bad({ first_name: "A", gender: "X" }, "gender");
    await bad({ first_name: "A", avatar_url: "https://evil.example/a.jpg" }, "avatar_url");
  });

  test("Profil per grup: simpan satu grup tidak mengubah nama; NIK hanya tersamar di respons", async () => {
    const token = (await login(uniqEmail())).body.access_token;
    await call("PATCH", "/me", token, { first_name: "Sari", last_name: "Dewi" });

    const nik = await call("PATCH", "/me", token, { id_number: "3201 2345 6789 0001" });
    expect(nik.status).toBe(200);
    expect(nik.body).toMatchObject({ name: "Sari Dewi", first_name: "Sari", last_name: "Dewi", id_number_masked: "3201********0001" });
    expect(nik.body.id_number).toBeUndefined();
    expect((await call("GET", "/me", token)).body.id_number_masked).toBe("3201********0001");
    // prefill checkout memakai NIK utuh yang sama
    expect((await call("GET", "/me/checkout-profile", token)).body.id_number).toBe("3201234567890001");

    const bad = await call("PATCH", "/me", token, { id_number: "12345" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: "VALIDATION_ERROR", field: "id_number" });

    const cleared = await call("PATCH", "/me", token, { id_number: "" });
    expect(cleared.body).toMatchObject({ id_number_masked: "", name: "Sari Dewi" });

    const dob = await call("PATCH", "/me", token, { birth_date: "1999-05-04", gender: "P" });
    expect(dob.body).toMatchObject({ name: "Sari Dewi", birth_date: "1999-05-04", gender: "P" });
  });

  test("Pengaturan: GET default, PATCH sebagian tersimpan, validasi", async () => {
    const token = (await login(uniqEmail())).body.access_token;
    const first = await call("GET", "/me/preferences", token);
    expect(first.status).toBe(200);
    // akun baru belum pernah setuju WA di checkout -> WA mati, email nyala
    expect(first.body).toEqual({
      notify_wa_orders: false,
      notify_wa_reminders: false,
      notify_email_orders: true,
      notify_email_reminders: true,
      theme: "system",
      locale: null,
      sidebar: "panel",
    });

    const saved = await call("PATCH", "/me/preferences", token, { notify_email_reminders: false, theme: "dark", locale: "en" });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ notify_email_reminders: false, notify_wa_orders: false, theme: "dark", locale: "en", sidebar: "panel" });
    expect((await call("GET", "/me/preferences", token)).body).toEqual(saved.body);

    const rail = await call("PATCH", "/me/preferences", token, { sidebar: "rail" });
    expect(rail.body).toMatchObject({ sidebar: "rail", theme: "dark", notify_email_reminders: false });

    for (const body of [{}, { theme: "blue" }, { notify_wa_orders: "ya" }, { unknown: true }]) {
      const res = await call("PATCH", "/me/preferences", token, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await call("GET", "/me/preferences")).status).toBe(401);
  });

  describe("default WhatsApp mengikuti persetujuan WA di checkout (migration 016)", () => {
    const waPrefs = async (token: string) => {
      const { notify_wa_orders, notify_wa_reminders, notify_email_orders, notify_email_reminders } = (
        await call("GET", "/me/preferences", token)
      ).body;
      return { notify_wa_orders, notify_wa_reminders, notify_email_orders, notify_email_reminders };
    };
    const checkout = async (token: string, wa_consent: "Ya" | "Tidak") => {
      const ev = await createEventWithCategory({ quota: 10 });
      expect((await call("POST", "/orders", token, { ...orderBody(ev.eventId, ev.categoryId), wa_consent })).status).toBe(201);
    };
    const off = { notify_wa_orders: false, notify_wa_reminders: false, notify_email_orders: true, notify_email_reminders: true };
    const on = { ...off, notify_wa_orders: true, notify_wa_reminders: true };

    test("belum pernah setuju -> mati; checkout Tidak tetap mati; sekali Ya (checkout mana pun) -> nyala", async () => {
      const { token } = await createCustomer();
      expect(await waPrefs(token)).toEqual(off);
      await checkout(token, "Tidak");
      expect(await waPrefs(token)).toEqual(off);
      await checkout(token, "Ya");
      expect(await waPrefs(token)).toEqual(on);
      // checkout berikutnya memilih Tidak tidak mencabut default dari persetujuan sebelumnya
      await checkout(token, "Tidak");
      expect(await waPrefs(token)).toEqual(on);
    });

    test("toggle yang diubah customer selalu dipakai, apa pun persetujuan checkout-nya", async () => {
      const agreed = await createCustomer();
      await checkout(agreed.token, "Ya");
      const saved = await call("PATCH", "/me/preferences", agreed.token, { notify_wa_orders: false });
      expect(saved.body).toMatchObject({ notify_wa_orders: false, notify_wa_reminders: true });
      await checkout(agreed.token, "Ya");
      expect(await waPrefs(agreed.token)).toEqual({ ...on, notify_wa_orders: false });

      const never = await createCustomer();
      const onAnyway = await call("PATCH", "/me/preferences", never.token, { notify_wa_reminders: true });
      expect(onAnyway.body).toMatchObject({ notify_wa_orders: false, notify_wa_reminders: true });
      // menyimpan preferensi lain tidak "membekukan" toggle WA yang belum pernah diubah
      await call("PATCH", "/me/preferences", never.token, { theme: "dark" });
      await checkout(never.token, "Ya");
      expect(await waPrefs(never.token)).toEqual(on);
      const [row] = await sql<{ notify_wa_orders: boolean | null; notify_wa_reminders: boolean | null }[]>`
        SELECT notify_wa_orders, notify_wa_reminders FROM customers WHERE id = ${never.id}
      `;
      expect(row).toEqual({ notify_wa_orders: null, notify_wa_reminders: true });
    });

    test("migration 016: kolom WA boleh NULL tanpa default (NULL = belum pernah diubah); email tetap NOT NULL DEFAULT true", async () => {
      const cols = await sql<{ column_name: string; is_nullable: string; column_default: string | null }[]>`
        SELECT column_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'customers' AND column_name LIKE 'notify_%' ORDER BY column_name
      `;
      expect(cols.map((c) => ({ ...c }))).toEqual([
        { column_name: "notify_email_orders", is_nullable: "NO", column_default: "true" },
        { column_name: "notify_email_reminders", is_nullable: "NO", column_default: "true" },
        { column_name: "notify_wa_orders", is_nullable: "YES", column_default: null },
        { column_name: "notify_wa_reminders", is_nullable: "YES", column_default: null },
      ]);
    });
  });

  test("tanpa token -> 401; /auth/register sudah dihapus", async () => {
    expect((await call("GET", "/me")).status).toBe(401);
    expect((await call("PATCH", "/me", undefined, { name: "X Y" })).status).toBe(401);
    expect((await call("POST", "/auth/register", undefined, { name: "Budi", email: uniqEmail() })).status).toBe(404);
  });
});
