import jwt from "jsonwebtoken";
import { sql } from "../../db/client";
import { sendOtpEmail } from "../../utils/email";
import { rateLimit } from "../../utils/rate-limit";
import { ok, fail, type Result } from "../../types/result";
import { profileCompleteSql } from "../../utils/profile-completion";
import type { GoogleProfile } from "../../utils/google-oauth";

type CustomerRow = { id: number; name: string | null; email: string };
type OtpRow = { id: number; expires_at: Date };

export type OtpData = {
  access_token: string;
  customer: { id: number; name: string | null; email: string };
  /** true = akun baru / nama belum diisi; klien menampilkan langkah "isi nama" lalu PATCH /me */
  needs_name: boolean;
  /** false = akun baru / data wajib belum lengkap; app mobile menampilkan Lengkapi Profil (migration 025) */
  profile_complete: boolean;
};

const sign = (payload: object) => jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: "24h" });

export const authService = {
  // Satu alur masuk/daftar (web & mobile): email -> OTP. Email baru = akun dibuat tanpa nama;
  // verify-otp mengembalikan needs_name: true sampai nama diisi lewat PATCH /me.
  async sendOtp(email: string): Promise<Result<{ message: string }>> {
    const [recent] = await sql<{ c: number }[]>`
      SELECT COUNT(*)::int AS c FROM otp_codes
      WHERE purpose = 'customer_login' AND email = ${email} AND created_at > LOCALTIMESTAMP - interval '5 minutes'
    `;
    if (recent.c >= 3) return fail(429, "too many OTP requests, try again later");
    const [existing] = await sql<(CustomerRow & { deactivated_at: Date | null })[]>`
      SELECT id, deactivated_at FROM customers WHERE email = ${email}
    `;
    if (existing?.deactivated_at) return fail(403, "this account has been deactivated", "ACCOUNT_DEACTIVATED");
    if (!existing) {
      await sql`INSERT INTO customers (email) VALUES (${email})`;
    }
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const [otp] = await sql<{ id: number }[]>`
      INSERT INTO otp_codes (email, code, expires_at)
      VALUES (${email}, ${code}, LOCALTIMESTAMP + interval '5 minutes')
      RETURNING id
    `;
    try {
      await sendOtpEmail(email, code);
    } catch (e) {
      // Email tidak terkirim: hapus OTP-nya supaya tidak ikut dihitung batas 3 permintaan/5 menit
      // (pengguna tidak pernah menerima kode itu) dan balas 503 yang jelas, bukan 500 generik.
      console.error("[auth] gagal mengirim OTP:", e);
      await sql`DELETE FROM otp_codes WHERE id = ${otp.id}`;
      return fail(503, "OTP email could not be sent, try again later", "EMAIL_UNAVAILABLE");
    }
    return ok({ message: "OTP sent to email" });
  },

  async verifyOtp(email: string, code: string): Promise<Result<OtpData>> {
    if (!rateLimit(`verify:${email}`, 5, 10 * 60 * 1000)) return fail(429, "too many attempts, try again later");
    const [otp] = await sql<OtpRow[]>`
      SELECT * FROM otp_codes
      WHERE purpose = 'customer_login' AND email = ${email} AND code = ${code} AND used = false
        AND expires_at > LOCALTIMESTAMP
      ORDER BY created_at DESC
      LIMIT 1
    `;
    if (!otp) return fail(401, "invalid OTP code");

    const [customer] = await sql<(CustomerRow & { deactivated_at: Date | null; profile_complete: boolean })[]>`
      SELECT id, name, email, deactivated_at, ${profileCompleteSql()} AS profile_complete FROM customers WHERE email = ${email}
    `;
    if (customer?.deactivated_at) return fail(403, "this account has been deactivated", "ACCOUNT_DEACTIVATED");
    await sql`UPDATE otp_codes SET used = true WHERE id = ${otp.id}`;
    return ok({
      access_token: sign({ customer_id: customer.id }),
      customer: { id: customer.id, name: customer.name, email: customer.email },
      needs_name: !customer.name?.trim(),
      profile_complete: customer.profile_complete,
    });
  },

  // Masuk/daftar dengan akun Google (email terverifikasi Google). Email baru = akun dibuat dengan nama & foto
  // Google; akun lama tetap dipakai (nama/foto hanya diisi bila masih kosong). Akun nonaktif ditolak.
  async loginWithGoogle(google: GoogleProfile): Promise<Result<OtpData>> {
    const [existing] = await sql<{ id: number; deactivated_at: Date | null }[]>`
      SELECT id, deactivated_at FROM customers WHERE lower(email) = ${google.email}
    `;
    if (existing?.deactivated_at) return fail(403, "this account has been deactivated", "ACCOUNT_DEACTIVATED");
    const name = google.name ? google.name.slice(0, 80) : null;
    const avatar = google.picture && google.picture.length <= 500 ? google.picture : null;
    if (!existing) {
      await sql`INSERT INTO customers (email, name, avatar_url) VALUES (${google.email}, ${name}, ${avatar})`;
    } else {
      await sql`
        UPDATE customers SET
          name = COALESCE(NULLIF(btrim(name), ''), ${name}),
          avatar_url = COALESCE(NULLIF(avatar_url, ''), ${avatar})
        WHERE id = ${existing.id}
      `;
    }
    const [customer] = await sql<(CustomerRow & { profile_complete: boolean })[]>`
      SELECT id, name, email, ${profileCompleteSql()} AS profile_complete FROM customers WHERE lower(email) = ${google.email}
    `;
    return ok({
      access_token: sign({ customer_id: customer.id }),
      customer: { id: customer.id, name: customer.name, email: customer.email },
      needs_name: !customer.name?.trim(),
      profile_complete: customer.profile_complete,
    });
  },
};
