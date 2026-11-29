import { beforeEach, describe, expect, test } from "bun:test";
import type { SendMailOptions } from "nodemailer";
import bcrypt from "bcryptjs";
import { mailer } from "../src/utils/email";
import { call, createAdmin, createCustomer, sql } from "./helpers";

// PLAN-v3 §3.3: Verifikasi EO (setuju / tolak + alasan / suspend + alasan / aktifkan), email ke EO, Pengguna, Dashboard platform.

const sent: SendMailOptions[] = [];
beforeEach(() => {
  sent.length = 0;
  mailer.send = async (o: SendMailOptions) => {
    sent.push(o);
    return {} as never;
  };
});

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function pendingOrganizer(verified = true) {
  const email = `eo-${uniq()}@test.local`;
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES ('EO Uji', ${email}, ${bcrypt.hashSync("rahasia-123", 4)}, 'pending', ${verified ? new Date() : null})
    RETURNING id
  `;
  return { id: o.id, email };
}

const eoLogin = (email: string) => call("POST", "/backstage/login", undefined, { role: "organizer", email, password: "rahasia-123" });

describe("verifikasi EO oleh admin", () => {
  test("setujui: hanya pending + email terverifikasi; EO bisa login & dapat email", async () => {
    const admin = await createAdmin();
    const unverified = await pendingOrganizer(false);
    const early = await call("POST", `/admin/organizers/${unverified.id}/approve`, admin.token);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("EMAIL_NOT_VERIFIED");

    const eo = await pendingOrganizer();
    const res = await call("POST", `/admin/organizers/${eo.id}/approve`, admin.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "active", reviewed_by_name: "Admin Test" });
    expect(sent.find((m) => m.to === eo.email)?.subject).toMatch(/disetujui/);
    expect((await eoLogin(eo.email)).status).toBe(200);

    const twice = await call("POST", `/admin/organizers/${eo.id}/approve`, admin.token);
    expect(twice.status).toBe(409);
  });

  test("tolak wajib alasan; alasan tampil di login EO & email", async () => {
    const admin = await createAdmin();
    const eo = await pendingOrganizer();
    expect((await call("POST", `/admin/organizers/${eo.id}/reject`, admin.token, { reason: "" })).status).toBe(400);
    const res = await call("POST", `/admin/organizers/${eo.id}/reject`, admin.token, { reason: "Dokumen belum lengkap" });
    expect(res.body).toMatchObject({ status: "rejected", rejection_reason: "Dokumen belum lengkap" });
    expect(String(sent.find((m) => m.to === eo.email)?.text)).toContain("Dokumen belum lengkap");
    expect((await eoLogin(eo.email)).body.error).toMatchObject({ code: "ORGANIZER_REJECTED", reason: "Dokumen belum lengkap" });
  });

  test("suspend langsung memutus sesi EO; unsuspend mengaktifkan lagi; Wavy Official tidak bisa disuspend", async () => {
    const admin = await createAdmin();
    const eo = await pendingOrganizer();
    await call("POST", `/admin/organizers/${eo.id}/approve`, admin.token);
    const token = (await eoLogin(eo.email)).body.access_token;
    expect((await call("GET", "/backstage/me", token)).status).toBe(200);

    const sus = await call("POST", `/admin/organizers/${eo.id}/suspend`, admin.token, { reason: "Laporan penipuan" });
    expect(sus.body.status).toBe("suspended");
    expect((await call("GET", "/backstage/me", token)).body.error.code).toBe("ORGANIZER_SUSPENDED");

    expect((await call("POST", `/admin/organizers/${eo.id}/unsuspend`, admin.token)).body.status).toBe("active");
    expect((await call("GET", "/backstage/me", token)).status).toBe(200);

    const [official] = await sql<{ id: number }[]>`SELECT id FROM organizers WHERE is_official`;
    expect((await call("POST", `/admin/organizers/${official.id}/suspend`, admin.token, { reason: "uji coba" })).status).toBe(409);
  });

  test("EO tidak bisa membuka menu admin (403)", async () => {
    const admin = await createAdmin();
    const eo = await pendingOrganizer();
    await call("POST", `/admin/organizers/${eo.id}/approve`, admin.token);
    const token = (await eoLogin(eo.email)).body.access_token;
    for (const path of ["/admin/organizers", "/admin/users?type=customer", "/admin/platform/stats"]) {
      const res = await call("GET", path, token);
      expect(res.status).toBe(403);
    }
    expect((await call("POST", `/admin/organizers/${eo.id}/suspend`, token, { reason: "diri sendiri" })).status).toBe(403);
  });
});

describe("Pengguna & Dashboard platform", () => {
  test("daftar per tipe + filter status/q; platform stats berisi jumlah EO per status", async () => {
    const admin = await createAdmin();
    const eo = await pendingOrganizer();
    await createCustomer();
    const list = await call("GET", "/admin/organizers?status=pending", admin.token);
    expect(list.body.every((o: any) => o.status === "pending")).toBe(true);
    expect(list.body.some((o: any) => o.id === eo.id)).toBe(true);
    expect((await call("GET", "/admin/organizers?status=xx", admin.token)).status).toBe(400);

    const found = await call("GET", `/admin/users?type=organizer&q=${encodeURIComponent(eo.email)}`, admin.token);
    expect(found.body.map((o: any) => o.id)).toEqual([eo.id]);
    expect((await call("GET", "/admin/users?type=customer", admin.token)).body.length).toBeGreaterThan(0);
    expect((await call("GET", "/admin/users?type=staff", admin.token)).status).toBe(200);
    expect((await call("GET", "/admin/users?type=robot", admin.token)).status).toBe(400);

    const stats = await call("GET", "/admin/platform/stats", admin.token);
    expect(stats.status).toBe(200);
    expect(stats.body.organizers_by_status.pending).toBeGreaterThan(0);
    expect(stats.body).toHaveProperty("revenue");
    expect(stats.body).toHaveProperty("active_staff_count");
  });
});
