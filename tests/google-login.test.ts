import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import jwt from "jsonwebtoken";
import server from "../src/index";
import { sql } from "./helpers";

// GET tanpa mengikuti redirect, supaya Location bisa diperiksa
const get = (path: string) => server.fetch(new Request(`http://wavy.test/api/v1${path}`, { redirect: "manual" }));
const APP = "exp://192.168.1.5:8081/--/auth/google";
// tujuan kembali: Location (web & iOS langsung 302 ke app)
async function target(res: Response): Promise<URL> {
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!);
}
const idToken = (claims: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

describe("login Google", () => {
  let fetchSpy: ReturnType<typeof spyOn> | null = null;
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "client-123.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
    process.env.API_PUBLIC_URL = "https://api.wavy.test";
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = null;
  });
  const mockGoogle = (claims: Record<string, unknown>, ok = true) => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(ok ? { id_token: idToken(claims) } : { error: "invalid_grant" }), { status: ok ? 200 : 400 })
    );
  };
  const stateFor = (redirect = APP) => jwt.sign({ r: redirect, n: "x", p: "google" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
  const valid = (email: string, extra: Record<string, unknown> = {}) => ({
    iss: "https://accounts.google.com",
    aud: "client-123.apps.googleusercontent.com",
    exp: Math.floor(Date.now() / 1000) + 600,
    email,
    email_verified: true,
    name: "Nadia Putri",
    picture: "https://lh3.googleusercontent.com/a/foto",
    ...extra,
  });

  test("start: redirect app diarahkan ke Google dengan state; redirect asing ditolak", async () => {
    const res = await get(`/auth/google/start?redirect=${encodeURIComponent(APP)}`);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://api.wavy.test/api/v1/auth/google/callback");
    expect(loc.searchParams.get("state")).toBeTruthy();

    // web Wavy tetap redirect 302 biasa
    process.env.WEB_URL = "https://wavy.example";
    mockGoogle(valid(`w${Date.now()}@gmail.com`));
    const web = await get(`/auth/google/callback?code=w&state=${stateFor("https://wavy.example/auth/google")}`);
    expect(web.status).toBe(302);
    expect(new URL(web.headers.get("location")!).searchParams.get("token")).toBeTruthy();

    const evil = await get(`/auth/google/start?redirect=${encodeURIComponent("https://evil.example/steal")}`);
    expect(evil.status).toBe(400);
  });

  test("start tanpa konfigurasi -> kembali ke app dengan GOOGLE_NOT_CONFIGURED", async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const res = await get(`/auth/google/start?redirect=${encodeURIComponent(APP)}`);
    expect((await target(res)).searchParams.get("error")).toBe("GOOGLE_NOT_CONFIGURED");
  });

  test("callback: akun baru dibuat dari profil Google, token dikirim ke app; login ulang memakai akun yang sama", async () => {
    const email = `g${Date.now()}@gmail.com`;
    mockGoogle(valid(email.toUpperCase()));
    const res = await get(`/auth/google/callback?code=abc&state=${stateFor()}`);
    // iOS / tanpa user-agent Android: redirect 302 langsung ke skema app
    const loc = await target(res);
    expect(loc.href.startsWith(APP)).toBe(true);
    const token = loc.searchParams.get("token")!;
    expect(loc.searchParams.get("profile_complete")).toBe("0");
    const [row] = await sql`SELECT id, name, avatar_url FROM customers WHERE email = ${email}`;
    expect(row).toMatchObject({ name: "Nadia Putri", avatar_url: "https://lh3.googleusercontent.com/a/foto" });
    expect((jwt.verify(token, process.env.JWT_SECRET!) as any).customer_id).toBe(row.id);

    fetchSpy?.mockRestore();
    mockGoogle(valid(email, { name: "Nama Lain" }));
    await get(`/auth/google/callback?code=def&state=${stateFor()}`);
    const rows = await sql`SELECT name FROM customers WHERE email = ${email}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("Nadia Putri");
  });

  test("poll: hasil login diambil app lewat id sesi (sekali ambil); Android langsung kembali lewat intent://", async () => {
    const session = "s".repeat(10) + Date.now().toString(36).padEnd(30, "x");
    const start = await get(`/auth/google/start?redirect=${encodeURIComponent(APP)}&session=${session}`);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    expect((await (await get(`/auth/google/poll?session=${session}`)).json()).status).toBe("pending");

    mockGoogle(valid(`p${Date.now()}@gmail.com`));
    const cb = await server.fetch(
      new Request(`http://wavy.test/api/v1/auth/google/callback?code=x&state=${state}`, {
        headers: { "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/131 Mobile" },
      })
    );
    // Android: langsung 302 ke intent:// (Chrome membuka app sendiri), cadangannya halaman /google/done tanpa token
    expect(cb.status).toBe(302);
    const loc = cb.headers.get("location")!;
    expect(loc.startsWith("intent://192.168.1.5:8081/--/auth/google?")).toBe(true);
    expect(loc).toContain("#Intent;scheme=exp;S.browser_fallback_url=");
    const fallback = new URL(decodeURIComponent(loc.split("S.browser_fallback_url=")[1].split(";")[0]));
    expect(fallback.href.startsWith("https://api.wavy.test/api/v1/auth/google/done?")).toBe(true);
    expect(fallback.href).not.toContain("token");
    const done = await get(fallback.pathname.replace("/api/v1", "") + fallback.search);
    const html = await done.text();
    expect(html).toContain("Kembali ke Wavy");
    expect(html).toContain('href="intent://192.168.1.5:8081/--/auth/google#Intent;scheme=exp;end"');
    expect(html).not.toContain("<script");
    expect((await get(`/auth/google/done?ok=1&app=${encodeURIComponent("https://evil.example/x")}`)).status).toBe(404);

    // tukar kode ke Google berjalan di belakang; hasilnya menyusul lewat /poll
    expect(loc).not.toContain("token=");
    let body: any = { status: "pending" };
    for (let i = 0; i < 50 && body.status === "pending"; i++) {
      await Bun.sleep(20);
      body = await (await get(`/auth/google/poll?session=${session}`)).json();
    }
    expect(body.status).toBe("ok");
    expect(jwt.verify(body.access_token, process.env.JWT_SECRET!)).toBeTruthy();
    expect((await (await get(`/auth/google/poll?session=${session}`)).json()).status).toBe("pending");

    expect((await get(`/auth/google/poll?session=pendek`)).status).toBe(400);
    expect((await get(`/auth/google/start?redirect=${encodeURIComponent(APP)}&session=pendek`)).status).toBe(400);
  });

  test("callback menolak: email belum terverifikasi, audiens lain, akun nonaktif, state palsu, dibatalkan", async () => {
    mockGoogle(valid("x@gmail.com", { email_verified: false }));
    let res = await get(`/auth/google/callback?code=a&state=${stateFor()}`);
    expect((await target(res)).searchParams.get("error")).toBe("GOOGLE_FAILED");
    fetchSpy?.mockRestore();

    mockGoogle(valid("x@gmail.com", { aud: "lain" }));
    res = await get(`/auth/google/callback?code=a&state=${stateFor()}`);
    expect((await target(res)).searchParams.get("error")).toBe("GOOGLE_FAILED");
    fetchSpy?.mockRestore();

    const email = `off${Date.now()}@gmail.com`;
    await sql`INSERT INTO customers (email, deactivated_at) VALUES (${email}, now())`;
    mockGoogle(valid(email));
    res = await get(`/auth/google/callback?code=a&state=${stateFor()}`);
    const loc = await target(res);
    expect(loc.searchParams.get("error")).toBe("ACCOUNT_DEACTIVATED");
    expect(loc.searchParams.get("token")).toBeNull();

    res = await get(`/auth/google/callback?code=a&state=palsu`);
    expect(res.status).toBe(400);
    res = await get(`/auth/google/callback?error=access_denied&state=${stateFor()}`);
    expect((await target(res)).searchParams.get("error")).toBe("GOOGLE_CANCELLED");
  });
});
