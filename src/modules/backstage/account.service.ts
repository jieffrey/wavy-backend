import bcrypt from "bcryptjs";
import type { z } from "zod";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import { rateLimit } from "../../utils/rate-limit";
import { sendOrganizerVerificationEmail } from "../../utils/email";
import { organizerBlock, signBackstage, type BackstageActor } from "../../middleware/auth.middleware";
import type { organizerRegisterSchema, updateAccountSchema } from "./account.schema";

type RegisterInput = z.output<typeof organizerRegisterSchema>;
type AccountInput = z.output<typeof updateAccountSchema>;

type OrganizerRow = {
  id: number;
  name: string;
  email: string;
  password: string | null;
  status: string;
  is_official: boolean;
  whatsapp: string;
  event_types: string;
  social_link: string;
  email_verified_at: Date | null;
  rejection_reason: string;
  suspension_reason: string;
};

export type Account = {
  role: "admin" | "organizer";
  id: number;
  name: string;
  email: string;
  organizer?: { id: number; status: string; whatsapp: string; event_types: string; social_link: string };
};

const OTP_MINUTES = 10;

async function issueOrganizerOtp(email: string, name: string) {
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  await sql`
    INSERT INTO otp_codes (email, code, expires_at, purpose)
    VALUES (${email}, ${code}, LOCALTIMESTAMP + make_interval(mins => ${OTP_MINUTES}), 'organizer_verify')
  `;
  try {
    await sendOrganizerVerificationEmail(email, code, name);
  } catch (e) {
    // pendaftaran tetap tersimpan; EO bisa minta kirim ulang
    console.error("gagal mengirim email verifikasi EO:", e);
  }
}

const accountOfOrganizer = (o: OrganizerRow): Account => ({
  role: "organizer",
  id: o.id,
  name: o.name,
  email: o.email,
  organizer: { id: o.id, status: o.status, whatsapp: o.whatsapp, event_types: o.event_types, social_link: o.social_link },
});

const tooMany = () => fail(429, "too many attempts, try again later", "RATE_LIMITED");

export const accountService = {
  // Tahap 1 pendaftaran EO (alur 2 tahap dari riwayat git 23719cc / 1ebe059 / 226623b):
  // data EO -> status pending + OTP ke email. Email yang ditolak boleh mendaftar ulang;
  // pending yang belum verifikasi email juga boleh mengisi ulang (mis. salah ketik data).
  async registerOrganizer(input: RegisterInput): Promise<Result<{ message: string; status: string }>> {
    if (!rateLimit(`org-register:${input.email}`, 5, 15 * 60 * 1000)) return tooMany();
    const hash = bcrypt.hashSync(input.password, 10);
    const saved = await sql.begin(async (tx) => {
      const [existing] = await tx<{ id: number; status: string; email_verified_at: Date | null }[]>`
        SELECT id, status, email_verified_at FROM organizers WHERE email = ${input.email} FOR UPDATE
      `;
      const reusable =
        existing && (existing.status === "rejected" || (existing.status === "pending" && !existing.email_verified_at));
      if (existing && !reusable) return false;
      if (existing) {
        await tx`
          UPDATE organizers SET name = ${input.organizer_name}, password = ${hash}, status = 'pending',
            whatsapp = ${input.whatsapp}, event_types = ${input.event_types}, social_link = ${input.social_link ?? ""},
            email_verified_at = NULL, reviewed_at = NULL, reviewed_by = NULL, rejection_reason = '',
            created_at = now(), updated_at = now()
          WHERE id = ${existing.id}
        `;
      } else {
        await tx`
          INSERT INTO organizers (name, email, password, status, whatsapp, event_types, social_link)
          VALUES (${input.organizer_name}, ${input.email}, ${hash}, 'pending', ${input.whatsapp}, ${input.event_types},
                  ${input.social_link ?? ""})
        `;
      }
      return true;
    });
    if (!saved) return fail(409, "email sudah terdaftar sebagai EO", "EMAIL_TAKEN");
    await issueOrganizerOtp(input.email, input.organizer_name);
    return ok({ message: "kode verifikasi dikirim ke email", status: "pending" });
  },

  // Tahap 2: verifikasi email. Akun TIDAK aktif; tetap pending sampai admin menyetujui.
  async verifyOrganizerEmail(email: string, code: string): Promise<Result<{ message: string; status: string }>> {
    if (!rateLimit(`org-verify:${email}`, 5, 10 * 60 * 1000)) return tooMany();
    return sql.begin(async (tx): Promise<Result<{ message: string; status: string }>> => {
      const [otp] = await tx<{ id: number }[]>`
        SELECT id FROM otp_codes
        WHERE purpose = 'organizer_verify' AND email = ${email} AND code = ${code} AND used = false
          AND expires_at > LOCALTIMESTAMP
        ORDER BY created_at DESC LIMIT 1
        FOR UPDATE
      `;
      if (!otp) return fail(400, "kode salah atau kedaluwarsa", "INVALID_OTP");
      const updated = await tx`
        UPDATE organizers SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
        WHERE email = ${email} AND status = 'pending' AND NOT is_official
      `;
      if (updated.count === 0) return fail(404, "pendaftaran EO tidak ditemukan atau sudah diproses", "ORGANIZER_NOT_PENDING");
      await tx`UPDATE otp_codes SET used = true WHERE id = ${otp.id}`;
      return ok({ message: "email terverifikasi; akun menunggu persetujuan admin", status: "pending" });
    });
  },

  async resendOrganizerOtp(email: string): Promise<Result<{ message: string }>> {
    const [recent] = await sql<{ c: number }[]>`
      SELECT COUNT(*)::int AS c FROM otp_codes
      WHERE purpose = 'organizer_verify' AND email = ${email} AND created_at > now() - interval '5 minutes'
    `;
    if (recent.c >= 3) return fail(429, "too many OTP requests, try again later", "RATE_LIMITED");
    const [o] = await sql<{ name: string }[]>`
      SELECT name FROM organizers WHERE email = ${email} AND status = 'pending' AND email_verified_at IS NULL
    `;
    // jawaban sama walau email tidak terdaftar, supaya tidak bisa dipakai menebak email EO
    if (o) await issueOrganizerOtp(email, o.name);
    return ok({ message: "jika pendaftaran ada dan belum terverifikasi, kode baru dikirim" });
  },

  async login(
    role: "admin" | "organizer",
    email: string,
    password: string
  ): Promise<Result<{ access_token: string; account: Account }>> {
    const key = `backstage-login:${role}:${email.trim().toLowerCase()}`;
    const invalid = () =>
      rateLimit(key, 5, 15 * 60 * 1000)
        ? fail(401, "invalid email or password", "INVALID_CREDENTIALS")
        : fail(429, "too many login attempts, try again later", "RATE_LIMITED");

    if (role === "admin") {
      // email admin dicocokkan persis (scripts/create-admin.ts menyimpan apa adanya)
      const [a] = await sql<{ id: number; name: string; email: string; password: string }[]>`
        SELECT id, name, email, password FROM admins WHERE email = ${email.trim()}
      `;
      if (!a || !(await bcrypt.compare(password, a.password))) return invalid();
      return ok({
        access_token: signBackstage("admin", a.id),
        account: { role: "admin", id: a.id, name: a.name, email: a.email },
      });
    }

    const [o] = await sql<OrganizerRow[]>`
      SELECT * FROM organizers WHERE email = ${email.trim().toLowerCase()} AND NOT is_official
    `;
    if (!o || !o.password || !(await bcrypt.compare(password, o.password))) return invalid();
    const block = organizerBlock(o);
    if (block) return fail(403, block.message, block.code, block.details);
    return ok({ access_token: signBackstage("organizer", o.id), account: accountOfOrganizer(o) });
  },

  async me(actor: BackstageActor): Promise<Result<Account>> {
    if (actor.role === "admin") return ok({ role: "admin", id: actor.id, name: actor.name, email: actor.email });
    const [o] = await sql<OrganizerRow[]>`SELECT * FROM organizers WHERE id = ${actor.id}`;
    return ok(accountOfOrganizer(o));
  },

  async update(actor: BackstageActor, input: AccountInput): Promise<Result<Account>> {
    if (actor.role === "admin") {
      const [a] = await sql<{ id: number; name: string; email: string }[]>`
        UPDATE admins SET name = ${input.name} WHERE id = ${actor.id} RETURNING id, name, email
      `;
      return ok({ role: "admin", ...a });
    }
    const [o] = await sql<OrganizerRow[]>`
      UPDATE organizers SET name = ${input.name},
        whatsapp = ${input.whatsapp ?? sql`whatsapp`},
        event_types = ${input.event_types ?? sql`event_types`},
        social_link = ${input.social_link ?? sql`social_link`},
        updated_at = now()
      WHERE id = ${actor.id}
      RETURNING *
    `;
    return ok(accountOfOrganizer(o));
  },

  async changePassword(actor: BackstageActor, current: string, next: string): Promise<Result<{ message: string }>> {
    if (!rateLimit(`backstage-pw:${actor.role}:${actor.id}`, 5, 15 * 60 * 1000)) return tooMany();
    const [row] =
      actor.role === "admin"
        ? await sql<{ password: string | null }[]>`SELECT password FROM admins WHERE id = ${actor.id}`
        : await sql<{ password: string | null }[]>`SELECT password FROM organizers WHERE id = ${actor.id}`;
    if (!row?.password || !(await bcrypt.compare(current, row.password)))
      return fail(400, "current password is wrong", "WRONG_PASSWORD");
    const hash = bcrypt.hashSync(next, 10);
    if (actor.role === "admin") await sql`UPDATE admins SET password = ${hash} WHERE id = ${actor.id}`;
    else await sql`UPDATE organizers SET password = ${hash}, updated_at = now() WHERE id = ${actor.id}`;
    return ok({ message: "password changed" });
  },
};
