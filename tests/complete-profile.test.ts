import { describe, expect, mock, test } from "bun:test";

// OTP tidak dikirim ke SMTP sungguhan saat test (fungsi email lain tetap yang asli)
const realEmail = await import("../src/utils/email");
mock.module("../src/utils/email", () => ({ ...realEmail, sendOtpEmail: async () => {} }));

const { call, createCustomer, sql } = await import("./helpers");

const uniqEmail = () => `cp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function login(email: string) {
  expect((await call("POST", "/auth/send-otp", undefined, { email })).status).toBe(200);
  const [otp] = await sql<{ code: string }[]>`
    SELECT code FROM otp_codes WHERE email = ${email} ORDER BY created_at DESC LIMIT 1
  `;
  return call("POST", "/auth/verify-otp", undefined, { email, code: otp.code });
}

const valid = {
  first_name: " Budi ",
  last_name: "Santoso",
  birth_date: "2000-05-17",
  phone: "+62 812-3456-7890",
  gender: "L",
  agree_terms: true,
  agree_data: true,
};

describe("Lengkapi Profil (POST /me/complete-profile)", () => {
  test("akun baru: profile_complete false di verify-otp & GET /me; lengkap setelah submit, tersimpan di DB", async () => {
    const email = uniqEmail();
    const verify = await login(email);
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ needs_name: true, profile_complete: false });
    const token = verify.body.access_token;
    expect((await call("GET", "/me", token)).body).toMatchObject({ profile_complete: false, marketing_opt_in: false });

    const res = await call("POST", "/me/complete-profile", token, { ...valid, marketing_opt_in: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      email,
      name: "Budi Santoso",
      first_name: "Budi",
      last_name: "Santoso",
      birth_date: "2000-05-17",
      phone: "6281234567890",
      gender: "L",
      needs_name: false,
      profile_complete: true,
      marketing_opt_in: true,
    });

    const consents = await sql<{ consent_type: string; granted: boolean; version: string | null }[]>`
      SELECT consent_type, granted, version FROM customer_consents
      WHERE customer_id = ${res.body.id} ORDER BY consent_type
    `;
    expect(consents.map((c) => [c.consent_type, c.granted])).toEqual([
      ["data_processing", true],
      ["marketing", true],
      ["terms", true],
    ]);
    expect(consents.find((c) => c.consent_type === "terms")?.version).toBeTruthy();

    // keluar lalu masuk lagi: status tetap lengkap (dari server)
    const again = await login(email);
    expect(again.body).toMatchObject({ needs_name: false, profile_complete: true });
  });

  test("info promo opsional: tidak dicentang tetap lengkap, tercatat granted false", async () => {
    const { id, token } = await createCustomer();
    const res = await call("POST", "/me/complete-profile", token, { ...valid, gender: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ profile_complete: true, marketing_opt_in: false });
    const [m] = await sql<{ granted: boolean }[]>`
      SELECT granted FROM customer_consents WHERE customer_id = ${id} AND consent_type = 'marketing'
    `;
    expect(m.granted).toBe(false);
  });

  test("persetujuan wajib & field wajib divalidasi server; gagal = tidak ada yang tersimpan", async () => {
    const { id, token } = await createCustomer();
    const cases: [Record<string, unknown>, string][] = [
      [{ ...valid, agree_terms: false }, "agree_terms"],
      [{ ...valid, agree_data: undefined }, "agree_data"],
      [{ ...valid, first_name: "  " }, "first_name"],
      [{ ...valid, birth_date: undefined }, "birth_date"],
      [{ ...valid, birth_date: "2999-01-01" }, "birth_date"],
      [{ ...valid, phone: "" }, "phone"],
      [{ ...valid, phone: "0812abc" }, "phone"],
      [{ ...valid, profile_completed_at: "2020-01-01" }, ""],
    ];
    for (const [body, field] of cases) {
      const res = await call("POST", "/me/complete-profile", token, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      if (field) expect(res.body.error.field).toBe(field);
    }
    const [c] = await sql<{ profile_completed_at: Date | null }[]>`SELECT profile_completed_at FROM customers WHERE id = ${id}`;
    expect(c.profile_completed_at).toBeNull();
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM customer_consents WHERE customer_id = ${id}`;
    expect(n).toBe(0);
  });

  test("PATCH /me tidak bisa menandai lengkap; menghapus data wajib membuat profil tidak lengkap lagi", async () => {
    const { token } = await createCustomer();
    const patched = await call("PATCH", "/me", token, { first_name: "Ani", birth_date: "1999-01-01", phone: "628123456789" });
    expect(patched.status).toBe(200);
    expect(patched.body.profile_complete).toBe(false);

    expect((await call("POST", "/me/complete-profile", token, valid)).body.profile_complete).toBe(true);
    const cleared = await call("PATCH", "/me", token, { birth_date: null });
    expect(cleared.body.profile_complete).toBe(false);
  });

  test("tanpa token = 401", async () => {
    expect((await call("POST", "/me/complete-profile", undefined, valid)).status).toBe(401);
  });
});
