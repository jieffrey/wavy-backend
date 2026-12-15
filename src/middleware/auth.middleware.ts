import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import jwt from "jsonwebtoken";
import { sql } from "../db/client";
import { errorBody, type ErrorCode } from "../types/result";

// Tiga jenis sesi terpisah (PLAN-v3 §2):
//   customer  : { customer_id }                               — POST /auth/verify-otp
//   backstage : { typ: "backstage", role: "admin"|"organizer", sub } — POST /backstage/login (EO & admin)
//   staff     : { typ: "staff", sub, scope: "full"|"sync" }   — POST /staff/login (mobile)
// Token admin lama { admin_id } tetap diterima sebagai backstage admin selama masa transisi.

export type BackstageActor =
  | { role: "admin"; id: number; organizerId: null; name: string; email: string }
  | { role: "organizer"; id: number; organizerId: number; name: string; email: string };

export type StaffActor = {
  id: number;
  organizerId: number;
  name: string;
  email: string;
  isActive: boolean;
  deactivatedAt: Date | null;
  scope: "full" | "sync";
};

export type AppEnv = {
  Variables: { customerId: number; adminId: number; actor: BackstageActor; staff: StaffActor };
};

type Claims = Record<string, unknown>;

const readToken = (c: Context<AppEnv>) => {
  const auth = c.req.header("Authorization");
  return auth?.startsWith("Bearer ") ? auth.slice(7) : null;
};

const claims = (c: Context<AppEnv>): Claims | null => {
  const token = readToken(c);
  if (!token) return null;
  try {
    return jwt.verify(token, process.env.JWT_SECRET!) as Claims;
  } catch {
    return null;
  }
};

const deny = (c: Context<AppEnv>, status: 401 | 403, message: string, code?: ErrorCode, details?: Record<string, unknown>) =>
  c.json(errorBody(message, code, details), status);

export const signBackstage = (role: "admin" | "organizer", id: number) =>
  jwt.sign({ typ: "backstage", role, sub: String(id) }, process.env.JWT_SECRET!, { expiresIn: "24h" });

export const customerAuth = createMiddleware<AppEnv>(async (c, next) => {
  const id = claims(c)?.customer_id as number | undefined;
  if (!id) return c.json({ error: "unauthorized" }, 401);
  // akun yang sudah dinonaktifkan (migration 023): token lama langsung tidak berlaku
  const [customer] = await sql<{ deactivated_at: Date | null }[]>`SELECT deactivated_at FROM customers WHERE id = ${id}`;
  if (!customer) return c.json({ error: "unauthorized" }, 401);
  if (customer.deactivated_at) return deny(c, 401, "this account has been deactivated", "ACCOUNT_DEACTIVATED");
  c.set("customerId", id);
  await next();
});

// Pesan & kode untuk EO yang tidak aktif; dipakai login dan middleware (suspend langsung berlaku).
export function organizerBlock(o: { status: string; email_verified_at: Date | null; rejection_reason: string; suspension_reason: string }) {
  switch (o.status) {
    case "active":
      return null;
    case "pending":
      return {
        message: o.email_verified_at
          ? "akun Anda menunggu persetujuan admin. Kami kirim email setelah ditinjau."
          : "verifikasi email Anda dulu dengan kode OTP yang kami kirim.",
        code: "ORGANIZER_PENDING" as const,
        details: { email_verified: !!o.email_verified_at },
      };
    case "rejected":
      return {
        message: "pengajuan kerja sama Anda belum disetujui.",
        code: "ORGANIZER_REJECTED" as const,
        details: { reason: o.rejection_reason },
      };
    default:
      return {
        message: "akun EO Anda sedang ditangguhkan. Hubungi admin untuk informasi lebih lanjut.",
        code: "ORGANIZER_SUSPENDED" as const,
        details: { reason: o.suspension_reason },
      };
  }
}

// EO & admin. Status EO dibaca dari DB di setiap request supaya suspend langsung berlaku.
// Hasil: actor, atau Response penolakan.
async function loadActor(c: Context<AppEnv>): Promise<BackstageActor | Response> {
  const p = claims(c);
  if (!p) return deny(c, 401, "unauthorized");
  const legacyAdmin = typeof p.admin_id === "number" ? p.admin_id : null;
  const role = legacyAdmin ? "admin" : p.typ === "backstage" ? p.role : null;
  const id = legacyAdmin ?? Number(p.sub);
  if ((role !== "admin" && role !== "organizer") || !Number.isInteger(id)) return deny(c, 401, "unauthorized");

  if (role === "admin") {
    const [a] = await sql<{ id: number; name: string; email: string }[]>`SELECT id, name, email FROM admins WHERE id = ${id}`;
    if (!a) return deny(c, 401, "unauthorized");
    return { role: "admin", id: a.id, organizerId: null, name: a.name, email: a.email };
  }
  const [o] = await sql<
    {
      id: number;
      name: string;
      email: string;
      status: string;
      is_official: boolean;
      email_verified_at: Date | null;
      rejection_reason: string;
      suspension_reason: string;
    }[]
  >`SELECT id, name, email, status, is_official, email_verified_at, rejection_reason, suspension_reason FROM organizers WHERE id = ${id}`;
  if (!o || o.is_official) return deny(c, 401, "unauthorized");
  const block = organizerBlock(o);
  if (block) return deny(c, 403, block.message, block.code, block.details);
  return { role: "organizer", id: o.id, organizerId: o.id, name: o.name, email: o.email };
}

const setActor = (c: Context<AppEnv>, actor: BackstageActor) => {
  c.set("actor", actor);
  if (actor.role === "admin") c.set("adminId", actor.id);
};

export const backstageAuth = createMiddleware<AppEnv>(async (c, next) => {
  const actor = await loadActor(c);
  if (actor instanceof Response) return actor;
  setActor(c, actor);
  await next();
});

// Hanya admin (Verifikasi EO, Pengguna, Dashboard platform). Dipasang setelah backstageAuth.
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("actor")?.role !== "admin") return deny(c, 403, "admin only", "FORBIDDEN");
  await next();
});

// Route /admin/* = backstage + admin saja (EO -> 403).
export const adminAuth = createMiddleware<AppEnv>(async (c, next) => {
  const actor = await loadActor(c);
  if (actor instanceof Response) return actor;
  if (actor.role !== "admin") return deny(c, 403, "admin only", "FORBIDDEN");
  setActor(c, actor);
  await next();
});

// ---------------------------------------------------------------------------
// Staff (mobile). Token full = 12 jam; staff nonaktif hanya mendapat token sync (1 jam) supaya scan
// yang dibuat sebelum dinonaktifkan tetap bisa dikirim (PLAN-v3 §7.3).
// ---------------------------------------------------------------------------
export const signStaff = (id: number, scope: "full" | "sync") =>
  jwt.sign({ typ: "staff", sub: String(id), scope }, process.env.JWT_SECRET!, { expiresIn: scope === "full" ? "12h" : "1h" });

const staffMiddleware = (allowSyncScope: boolean) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const p = claims(c);
    const id = Number(p?.sub);
    if (!p || p.typ !== "staff" || !Number.isInteger(id)) return deny(c, 401, "unauthorized");
    const scope = p.scope === "sync" ? "sync" : "full";
    const [s] = await sql<{ id: number; organizer_id: number; name: string; email: string; is_active: boolean; deactivated_at: Date | null }[]>`
      SELECT id, organizer_id, name, email, is_active, deactivated_at FROM staff WHERE id = ${id}
    `;
    if (!s) return deny(c, 401, "unauthorized");
    // status dibaca dari DB tiap request: penonaktifan langsung berlaku untuk semua endpoint selain sinkron
    if ((!s.is_active || scope === "sync") && !allowSyncScope)
      return deny(c, 403, "akun petugas dinonaktifkan", "STAFF_INACTIVE", { deactivated_at: s.deactivated_at });
    c.set("staff", {
      id: s.id,
      organizerId: s.organizer_id,
      name: s.name,
      email: s.email,
      isActive: s.is_active,
      deactivatedAt: s.deactivated_at,
      scope,
    });
    await next();
  });

export const staffAuth = staffMiddleware(false);
// hanya POST /staff/sync: menerima staff nonaktif / token sync; tiap scan dinilai per waktu scan
export const staffSyncAuth = staffMiddleware(true);
