import { describe, expect, mock, test } from "bun:test";

// OTP tidak dikirim ke SMTP sungguhan saat test
const realEmail = await import("../src/utils/email");
mock.module("../src/utils/email", () => ({ ...realEmail, sendOtpEmail: async () => {} }));

const { call, sql } = await import("./helpers");

const uniqEmail = () => `deact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
const latestCode = async (email: string) =>
  (await sql<{ code: string }[]>`SELECT code FROM otp_codes WHERE email = ${email} ORDER BY created_at DESC LIMIT 1`)[0].code;

async function signedIn(email: string) {
  expect((await call("POST", "/auth/send-otp", undefined, { email })).status).toBe(200);
  const verify = await call("POST", "/auth/verify-otp", undefined, { email, code: await latestCode(email) });
  expect(verify.status).toBe(200);
  return verify.body.access_token as string;
}

describe("Hapus Akun: OTP email -> konfirmasi -> nonaktif", () => {
  test("email lain ditolak EMAIL_MISMATCH; OTP salah ditolak; alur lengkap menonaktifkan akun", async () => {
    const email = uniqEmail();
    const token = await signedIn(email);

    expect((await call("POST", "/auth/send-otp", undefined, { email })).status).toBe(200);
    const code = await latestCode(email);

    const mismatch = await call("POST", "/me/deactivate/verify", token, { email: uniqEmail(), code });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("EMAIL_MISMATCH");

    const wrong = await call("POST", "/me/deactivate/verify", token, { email, code: code === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(400);

    // belum dikonfirmasi: akun masih aktif
    expect((await call("GET", "/me", token)).status).toBe(200);

    const verified = await call("POST", "/me/deactivate/verify", token, { email, code });
    expect(verified.status).toBe(200);
    const done = await call("POST", "/me/deactivate", token, { confirm_token: verified.body.confirm_token });
    expect(done.status).toBe(200);

    const me = await call("GET", "/me", token);
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe("ACCOUNT_DEACTIVATED");
    const again = await call("POST", "/auth/send-otp", undefined, { email });
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe("ACCOUNT_DEACTIVATED");
  });

  test("confirm_token akun lain / palsu ditolak", async () => {
    const token = await signedIn(uniqEmail());
    const bad = await call("POST", "/me/deactivate", token, { confirm_token: "not-a-token" });
    expect(bad.status).toBe(400);
  });
});
