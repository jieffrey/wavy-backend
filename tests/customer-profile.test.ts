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

const { call, sql } = await import("./helpers");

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
    expect(first.body).toEqual({
      notify_wa_orders: true,
      notify_wa_reminders: true,
      notify_email_orders: true,
      notify_email_reminders: true,
      theme: "system",
      locale: null,
      sidebar: "panel",
    });

    const saved = await call("PATCH", "/me/preferences", token, { notify_email_reminders: false, theme: "dark", locale: "en" });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ notify_email_reminders: false, notify_wa_orders: true, theme: "dark", locale: "en", sidebar: "panel" });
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

  test("tanpa token -> 401; /auth/register sudah dihapus", async () => {
    expect((await call("GET", "/me")).status).toBe(401);
    expect((await call("PATCH", "/me", undefined, { name: "X Y" })).status).toBe(401);
    expect((await call("POST", "/auth/register", undefined, { name: "Budi", email: uniqEmail() })).status).toBe(404);
  });
});
