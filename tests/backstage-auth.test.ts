import { beforeEach, describe, expect, test } from "bun:test";
import type { SendMailOptions } from "nodemailer";
import { mailer } from "../src/utils/email";
import { call, createAdmin, createCustomer, sql } from "./helpers";

// PLAN-v3 §2: daftar EO 2 tahap, login backstage per role, suspend langsung berlaku, Pengaturan akun.

const sent: SendMailOptions[] = [];
beforeEach(() => {
  sent.length = 0;
  mailer.send = async (o: SendMailOptions) => {
    sent.push(o);
    return {} as never;
  };
});

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const registerBody = (email: string) => ({
  organizer_name: "Gelombang Test",
  email,
  password: "rahasia-123",
  whatsapp: "+62 812 3456 7890",
  event_types: "Konser musik",
  social_link: "https://instagram.com/gelombang",
});

const latestOtp = async (email: string) =>
  (
    await sql<{ code: string }[]>`
      SELECT code FROM otp_codes WHERE purpose = 'organizer_verify' AND email = ${email} ORDER BY created_at DESC LIMIT 1
    `
  )[0]?.code;

const login = (role: "admin" | "organizer", email: string, password: string) =>
  call("POST", "/backstage/login", undefined, { role, email, password });

async function registerVerified(email = `eo-${uniq()}@test.local`) {
  expect((await call("POST", "/auth/organizer/register", undefined, registerBody(email))).status).toBe(201);
  const verify = await call("POST", "/auth/organizer/verify-email", undefined, { email, code: await latestOtp(email) });
  expect(verify.status).toBe(200);
  return email;
}

const approve = (email: string) =>
  sql`UPDATE organizers SET status = 'active', reviewed_at = now() WHERE email = ${email}`;

describe("pendaftaran EO 2 tahap", () => {
  test("daftar -> OTP terkirim -> verifikasi email -> tetap pending; login menjelaskan status", async () => {
    const email = `eo-${uniq()}@test.local`;
    const reg = await call("POST", "/auth/organizer/register", undefined, registerBody(email.toUpperCase()));
    expect(reg.status).toBe(201);
    expect(sent.map((m) => m.to)).toContain(email); // email dinormalisasi huruf kecil

    const early = await login("organizer", email, "rahasia-123");
    expect(early.status).toBe(403);
    expect(early.body.error).toMatchObject({ code: "ORGANIZER_PENDING", email_verified: false });

    const wrong = await call("POST", "/auth/organizer/verify-email", undefined, { email, code: "000000" });
    expect(wrong.status).toBe(400);
    const ok = await call("POST", "/auth/organizer/verify-email", undefined, { email, code: await latestOtp(email) });
    expect(ok.status).toBe(200);
    const [row] = await sql<{ status: string; email_verified_at: Date | null }[]>`
      SELECT status, email_verified_at FROM organizers WHERE email = ${email}
    `;
    expect(row.status).toBe("pending");
    expect(row.email_verified_at).toBeInstanceOf(Date);

    const waiting = await login("organizer", email, "rahasia-123");
    expect(waiting.body.error).toMatchObject({ code: "ORGANIZER_PENDING", email_verified: true });
  });

  test("email terverifikasi & pending tidak bisa didaftarkan ulang (409); ditolak boleh daftar ulang", async () => {
    const email = await registerVerified();
    const again = await call("POST", "/auth/organizer/register", undefined, registerBody(email));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("EMAIL_TAKEN");

    await sql`UPDATE organizers SET status = 'rejected', rejection_reason = 'data kurang' WHERE email = ${email}`;
    const rejected = await login("organizer", email, "rahasia-123");
    expect(rejected.body.error).toMatchObject({ code: "ORGANIZER_REJECTED", reason: "data kurang" });
    expect((await call("POST", "/auth/organizer/register", undefined, registerBody(email))).status).toBe(201);
    const [row] = await sql<{ status: string; email_verified_at: Date | null }[]>`
      SELECT status, email_verified_at FROM organizers WHERE email = ${email}
    `;
    expect(row).toEqual({ status: "pending", email_verified_at: null });
  });

  test("validasi: password < 8, whatsapp bukan nomor -> 400 VALIDATION_ERROR", async () => {
    const bad = await call("POST", "/auth/organizer/register", undefined, { ...registerBody(`x-${uniq()}@t.id`), password: "123" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: "VALIDATION_ERROR", field: "password" });
    const wa = await call("POST", "/auth/organizer/register", undefined, { ...registerBody(`x-${uniq()}@t.id`), whatsapp: "abc" });
    expect(wa.body.error.field).toBe("whatsapp");
  });

  test("Wavy Official tidak bisa login", async () => {
    const res = await login("organizer", "official@wavy.invalid", "apa-saja-123");
    expect(res.status).toBe(401);
  });
});

describe("login & sesi backstage", () => {
  test("EO aktif login -> /backstage/me role organizer; suspend langsung memutus token yang sama", async () => {
    const email = await registerVerified();
    await approve(email);
    const res = await login("organizer", email, "rahasia-123");
    expect(res.status).toBe(200);
    const token = res.body.access_token;
    const me = await call("GET", "/backstage/me", token);
    expect(me.body).toMatchObject({ role: "organizer", email, organizer: { status: "active" } });

    await sql`UPDATE organizers SET status = 'suspended', suspended_at = now(), suspension_reason = 'pelanggaran' WHERE email = ${email}`;
    const after = await call("GET", "/backstage/me", token);
    expect(after.status).toBe(403);
    expect(after.body.error).toMatchObject({ code: "ORGANIZER_SUSPENDED", reason: "pelanggaran" });
  });

  test("admin login lewat /backstage/login dan /admin/login (alias); token EO ditolak di /admin/* (403)", async () => {
    const admin = await createAdmin();
    const bcrypt = (await import("bcryptjs")).default;
    await sql`UPDATE admins SET password = ${bcrypt.hashSync("admin-rahasia", 10)} WHERE id = ${admin.id}`;
    const [{ email }] = await sql<{ email: string }[]>`SELECT email FROM admins WHERE id = ${admin.id}`;
    const res = await login("admin", email, "admin-rahasia");
    expect(res.status).toBe(200);
    expect((await call("GET", "/backstage/me", res.body.access_token)).body.role).toBe("admin");
    expect((await call("GET", "/admin/stats", res.body.access_token)).status).toBe(200);
    expect((await call("POST", "/admin/login", undefined, { email, password: "admin-rahasia" })).status).toBe(200);

    const eoEmail = await registerVerified();
    await approve(eoEmail);
    const eo = await login("organizer", eoEmail, "rahasia-123");
    const denied = await call("GET", "/admin/stats", eo.body.access_token);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
  });

  test("token customer ditolak di backstage; password salah 401", async () => {
    const customer = await createCustomer();
    expect((await call("GET", "/backstage/me", customer.token)).status).toBe(401);
    const wrong = await login("organizer", `nobody-${uniq()}@test.local`, "xxxxxxxx");
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  test("Pengaturan akun: ubah profil & password (password lama wajib benar)", async () => {
    const email = await registerVerified();
    await approve(email);
    const token = (await login("organizer", email, "rahasia-123")).body.access_token;
    const upd = await call("PATCH", "/backstage/me", token, { name: "Gelombang Baru", whatsapp: "08123456789" });
    expect(upd.body).toMatchObject({ name: "Gelombang Baru", organizer: { whatsapp: "08123456789" } });

    const bad = await call("POST", "/backstage/me/password", token, { current_password: "salah", new_password: "baru-12345" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("WRONG_PASSWORD");
    const good = await call("POST", "/backstage/me/password", token, { current_password: "rahasia-123", new_password: "baru-12345" });
    expect(good.status).toBe(200);
    expect((await login("organizer", email, "baru-12345")).status).toBe(200);
  });
});
