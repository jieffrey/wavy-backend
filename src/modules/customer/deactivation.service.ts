import jwt from "jsonwebtoken";
import { sql } from "../../db/client";
import { rateLimit } from "../../utils/rate-limit";
import { ok, fail, type Result } from "../../types/result";

// Penonaktifan akun pelanggan (app mobile, Edit Profil -> Hapus Akun). Tiga langkah, semuanya butuh sesi:
//   1. klien meminta OTP ke email akun lewat POST /auth/send-otp (mekanisme OTP yang sama dengan login)
//   2. POST /me/deactivate/verify { email, code } -> email wajib = email akun sesi; OTP dicek & dipakai,
//      balasan = confirm_token (berlaku 10 menit, hanya untuk akun ini)
//   3. POST /me/deactivate { confirm_token } -> customers.deactivated_at diisi (migration 023)
// Data pesanan/tiket tidak dihapus. Setelah nonaktif, token sesi lama ditolak (customerAuth) dan email
// itu tidak bisa meminta OTP / masuk lagi.
const CONFIRM_TTL = "10m";

type ConfirmClaims = { typ?: unknown; customer_id?: unknown };

export const deactivationService = {
  async verify(customerId: number, email: string, code: string): Promise<Result<{ confirm_token: string; expires_in: number }>> {
    if (!rateLimit(`deactivate-verify:${customerId}`, 5, 10 * 60 * 1000)) return fail(429, "too many attempts, try again later");
    const [customer] = await sql<{ email: string }[]>`SELECT email FROM customers WHERE id = ${customerId}`;
    if (!customer) return fail(404, "customer not found");
    if (customer.email !== email) return fail(400, "email does not match this account", "EMAIL_MISMATCH", { field: "email" });

    const [otp] = await sql<{ id: number }[]>`
      SELECT id FROM otp_codes
      WHERE purpose = 'customer_login' AND email = ${email} AND code = ${code} AND used = false
        AND expires_at > LOCALTIMESTAMP
      ORDER BY created_at DESC
      LIMIT 1
    `;
    if (!otp) return fail(400, "invalid OTP code", "VALIDATION_ERROR", { field: "code" });
    await sql`UPDATE otp_codes SET used = true WHERE id = ${otp.id}`;

    const confirm_token = jwt.sign({ typ: "deactivate", customer_id: customerId }, process.env.JWT_SECRET!, {
      expiresIn: CONFIRM_TTL,
    });
    return ok({ confirm_token, expires_in: 600 });
  },

  async deactivate(customerId: number, confirmToken: string): Promise<Result<{ deactivated_at: string }>> {
    let claims: ConfirmClaims;
    try {
      claims = jwt.verify(confirmToken, process.env.JWT_SECRET!) as ConfirmClaims;
    } catch {
      return fail(400, "confirmation expired, verify your email again", "VALIDATION_ERROR", { field: "confirm_token" });
    }
    if (claims.typ !== "deactivate" || claims.customer_id !== customerId)
      return fail(403, "confirmation does not belong to this account", "FORBIDDEN");

    const [row] = await sql<{ deactivated_at: Date }[]>`
      UPDATE customers SET deactivated_at = now()
      WHERE id = ${customerId} AND deactivated_at IS NULL
      RETURNING deactivated_at
    `;
    if (!row) return fail(409, "this account has been deactivated", "ACCOUNT_DEACTIVATED");
    return ok({ deactivated_at: row.deactivated_at.toISOString() });
  },
};
