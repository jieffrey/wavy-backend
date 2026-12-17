import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { AppEnv } from "../../middleware/auth.middleware";
import { sendOtpSchema, verifyOtpSchema } from "./auth.schema";
import { authController } from "./auth.controller";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { authService } from "./auth.service";
import { putGoogleResult, takeGoogleResult, validSession } from "../../utils/google-pending";
import { allowedRedirect, exchangeGoogleCode, googleAuthUrl, googleCallbackUrl, googleConfigured } from "../../utils/google-oauth";

const authRoutes = new Hono<AppEnv>();

authRoutes.post(
  "/send-otp",
  zValidator<typeof sendOtpSchema, "json", AppEnv, string>("json", sendOtpSchema),
  authController.sendOtp
);
authRoutes.post(
  "/verify-otp",
  zValidator<typeof verifyOtpSchema, "json", AppEnv, string>("json", verifyOtpSchema),
  authController.verifyOtp
);

// --- Login Google (lihat utils/google-oauth.ts) ---
// state = JWT berumur 10 menit berisi URL kembali klien; mencegah CSRF dan redirect ke tujuan yang tidak diizinkan.
const back = (redirect: string, params: Record<string, string>) => {
  const url = new URL(redirect);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
};

// Kembali ke klien tanpa perlu menekan ✕ browser:
// - web: redirect 302 biasa.
// - iOS: redirect 302 langsung ke skema app (wavy://, exp://); sesi login iOS menangkapnya dan menutup sendiri.
// - Android: redirect 302 ke intent:// (cara Chrome membuka app dari halaman web). Rantai redirect berawal dari
//   ketukan pengguna di halaman Google, jadi Chrome membuka app dan tab ikut tertutup. Bila Chrome tetap menolak,
//   ia membuka browser_fallback_url = halaman /google/done (tombol Kembali ke Wavy + petunjuk tutup ✕).
// Token tidak pernah ditaruh di URL halaman cadangan; app mengambil hasilnya lewat GET /auth/google/poll.
const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const isAndroid = (c: Context<AppEnv>) => /android/i.test(c.req.header("user-agent") ?? "");

/** exp://host:8081/--/auth/google?x=1 -> intent://host:8081/--/auth/google?x=1#Intent;scheme=exp;...;end */
function intentUrl(appUrl: string, fallback?: string) {
  const scheme = appUrl.slice(0, appUrl.indexOf(":"));
  const rest = appUrl.slice(scheme.length + 1).replace(/^\/\//, "");
  const extra = fallback ? `S.browser_fallback_url=${encodeURIComponent(fallback)};` : "";
  return `intent://${rest}#Intent;scheme=${scheme};${extra}end`;
}

const publicBase = (c: Context<AppEnv>) => (process.env.API_PUBLIC_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
const plainAppUrl = (url: string) => {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
};

const toClient = (c: Context<AppEnv>, url: string, ok: boolean) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  if (/^https?:/i.test(url) || !isAndroid(c)) return c.redirect(url);
  const done = new URL(`${publicBase(c)}/api/v1/auth/google/done`);
  done.searchParams.set("ok", ok ? "1" : "0");
  done.searchParams.set("app", plainAppUrl(url));
  return c.redirect(intentUrl(url, done.toString()));
};

// Halaman cadangan Android bila Chrome tidak membuka app otomatis. Tanpa token; app memantau /poll.
authRoutes.get("/google/done", (c) => {
  const app = allowedRedirect(c.req.query("app"));
  if (!app || /^https?:/i.test(app)) return c.text("Tidak ditemukan", 404);
  const ok = c.req.query("ok") === "1";
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const href = escapeHtml(intentUrl(plainAppUrl(app)));
  return c.html(`<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#1C2654"><title>Wavy</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{min-height:100vh;display:flex;flex-direction:column;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#1C2654;color:#fff}
header{padding:28px 24px 0;text-align:center;font-weight:800;font-size:22px;letter-spacing:.2px}
header span{color:#FF5470}
.hero{flex:1;display:flex;align-items:center;justify-content:center;padding:24px}
.badge{width:88px;height:88px;border-radius:50%;background:${ok ? "#FF5470" : "#FF8A3D"};display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 14px rgba(255,255,255,.08)}
.sheet{background:#fff;color:#1b1b2f;border-radius:28px 28px 0 0;padding:28px 24px calc(28px + env(safe-area-inset-bottom));text-align:center}
h1{font-size:22px;margin:0 0 8px}p{color:#5b5b70;line-height:1.55;margin:0;font-size:15px}
a.btn{display:block;margin-top:22px;padding:15px;border-radius:12px;background:#2563EB;color:#fff;font-weight:700;font-size:16px;text-decoration:none}
small{display:block;margin-top:14px;color:#8a8aa0;font-size:13px;line-height:1.5}
</style></head><body>
<header>Wavy<span>.</span></header>
<div class="hero"><div class="badge">${ok
    ? '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
    : '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M12 7v6M12 17h.01"/></svg>'}</div></div>
<div class="sheet"><h1>${ok ? "Tinggal satu langkah lagi!" : "Login belum berhasil"}</h1>
<p>${ok ? "Ketuk tombol di bawah untuk kembali ke aplikasi Wavy dan menyelesaikan login." : "Kembali ke aplikasi Wavy untuk mencoba lagi."}</p>
<a class="btn" href="${href}" data-redirect="${href}">Kembali ke Wavy</a>
<small>Atau tutup halaman ini dengan tombol ✕ di kiri atas.</small></div>
</body></html>`);
});

authRoutes.get("/google/start", (c) => {
  const redirect = allowedRedirect(c.req.query("redirect"));
  if (!redirect) return c.json({ error: { code: "VALIDATION_ERROR", message: "redirect is not allowed", field: "redirect" } }, 400);
  const session = c.req.query("session");
  if (session !== undefined && !validSession(session))
    return c.json({ error: { code: "VALIDATION_ERROR", message: "invalid session", field: "session" } }, 400);
  if (!googleConfigured()) {
    if (session) putGoogleResult(session, { error: "GOOGLE_NOT_CONFIGURED" });
    return toClient(c, back(redirect, { error: "GOOGLE_NOT_CONFIGURED" }), false);
  }
  const state = jwt.sign({ r: redirect, s: session, n: randomUUID(), p: "google" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
  return c.redirect(googleAuthUrl(state, googleCallbackUrl(c.req.url)));
});

authRoutes.get("/google/callback", async (c) => {
  let redirect: string | null = null;
  let session: string | undefined;
  try {
    const payload = jwt.verify(c.req.query("state") ?? "", process.env.JWT_SECRET!) as { r?: string; s?: string; p?: string };
    redirect = payload.p === "google" ? allowedRedirect(payload.r) : null;
    session = validSession(payload.s) ? payload.s : undefined;
  } catch {
    redirect = null;
  }
  if (!redirect) return c.text("Sesi login Google tidak valid atau kedaluwarsa. Silakan ulangi dari aplikasi.", 400);
  const fail = (error: string) => {
    if (session) putGoogleResult(session, { error });
    return toClient(c, back(redirect!, { error }), false);
  };
  const code = c.req.query("code");
  // pengguna membatalkan di halaman Google
  if (!code) return fail("GOOGLE_CANCELLED");
  // App dengan id sesi: langsung kembali ke app tanpa menunggu tukar kode ke Google (beberapa detik lewat
  // ngrok). Jeda itu bisa membuat Chrome Android menganggap redirect tidak lagi berasal dari ketukan pengguna
  // sehingga app tidak terbuka. Hasilnya menyusul lewat GET /auth/google/poll.
  if (session && !/^https?:/i.test(redirect)) {
    const sid = session;
    const callbackUrl = googleCallbackUrl(c.req.url);
    void (async () => {
      const google = await exchangeGoogleCode(code, callbackUrl).catch(() => null);
      if (!google) return putGoogleResult(sid, { error: "GOOGLE_FAILED" });
      const res = await authService.loginWithGoogle(google).catch(() => null);
      if (!res?.ok) return putGoogleResult(sid, { error: res?.code ?? "GOOGLE_FAILED" });
      putGoogleResult(sid, { access_token: res.data.access_token, profile_complete: res.data.profile_complete });
    })();
    return toClient(c, back(redirect, { status: "pending" }), true);
  }
  const google = await exchangeGoogleCode(code, googleCallbackUrl(c.req.url)).catch(() => null);
  if (!google) return fail("GOOGLE_FAILED");
  const res = await authService.loginWithGoogle(google);
  if (!res.ok) return fail(res.code ?? "GOOGLE_FAILED");
  if (session) putGoogleResult(session, { access_token: res.data.access_token, profile_complete: res.data.profile_complete });
  return toClient(
    c,
    back(redirect, {
      token: res.data.access_token,
      profile_complete: res.data.profile_complete ? "1" : "0",
    }),
    true
  );
});

// Ambil hasil login Google untuk id sesi app (sekali ambil). 202 = belum selesai / tidak ada.
authRoutes.get("/google/poll", (c) => {
  const session = c.req.query("session");
  if (!validSession(session)) return c.json({ error: { code: "VALIDATION_ERROR", message: "invalid session", field: "session" } }, 400);
  const result = takeGoogleResult(session);
  if (!result) return c.json({ status: "pending" }, 202);
  if ("error" in result) return c.json({ status: "error", code: result.error });
  return c.json({ status: "ok", ...result });
});

export default authRoutes;