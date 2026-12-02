import { describe, expect, mock, test } from "bun:test";

// SMTP gagal (mis. port diblokir) -> send-otp harus 503 EMAIL_UNAVAILABLE, bukan 500,
// dan OTP yang tidak terkirim tidak boleh ikut dihitung batas 3 permintaan / 5 menit.
// failNext hanya aktif di test ini; di luar itu no-op (sama dengan mock di customer-profile.test.ts)
// supaya file test lain tidak ikut terpengaruh mock.module yang berlaku global.
let failNext = false;
const realEmail = await import("../src/utils/email");
mock.module("../src/utils/email", () => ({
  ...realEmail,
  sendOtpEmail: async () => {
    if (failNext) throw new Error("connect ECONNREFUSED smtp:587");
  },
}));

const { call, sql } = await import("./helpers");

const uniqEmail = () => `otp-fail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;

describe("send-otp saat email gagal terkirim", () => {
  test("503 EMAIL_UNAVAILABLE, OTP dihapus, dan tidak memicu limit 429", async () => {
    const email = uniqEmail();
    failNext = true;
    try {
      for (let i = 0; i < 4; i++) {
        const res = await call("POST", "/auth/send-otp", undefined, { email });
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ error: { code: "EMAIL_UNAVAILABLE" } });
      }
    } finally {
      failNext = false;
    }
    const [{ c }] = await sql<{ c: number }[]>`SELECT COUNT(*)::int AS c FROM otp_codes WHERE email = ${email}`;
    expect(c).toBe(0);

    // email pulih -> langsung bisa minta OTP, tanpa kena 429
    expect((await call("POST", "/auth/send-otp", undefined, { email })).status).toBe(200);
  });
});
