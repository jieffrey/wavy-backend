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

// Kembali ke klien. Web: redirect 302 biasa. App (wavy://, exp://): halaman "Kembali ke Wavy" yang mencoba
// membuka deep link (di Android lewat intent://, yang lebih andal di Chrome) dan meminta pengguna menutup tab
// bila app tidak terbuka otomatis. Saat tab ditutup, app mengambil hasilnya lewat GET /auth/google/poll
// (id sesi dari app, dibawa di state), jadi login tetap selesai walau deep link diblokir browser.
const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const androidIntent = (url: string) => {
  const m = url.match(/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i);
  return m ? `intent://${m[2]}#Intent;scheme=${m[1]};end` : url;
};
const toClient = (c: Context<AppEnv>, url: string, ok: boolean) => {
  if (/^https?:/i.test(url)) return c.redirect(url);
  const android = /android/i.test(c.req.header("user-agent") ?? "");
  const href = escapeHtml(android ? androidIntent(url) : url);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const title = ok ? "Login berhasil" : "Login belum berhasil";
  return c.html(`<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wavy</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#fff;color:#1b1b2f}
main{text-align:center;padding:24px;max-width:360px}h1{font-size:22px;margin:0 0 8px}p{color:#5b5b70;line-height:1.5;margin:0}
a{display:inline-block;margin-top:20px;padding:14px 28px;border-radius:12px;background:#2f5bea;color:#fff;font-weight:600;text-decoration:none}
small{display:block;margin-top:20px;color:#5b5b70;line-height:1.5}</style>
</head><body><main><h1>${title}</h1><p>Kembali ke aplikasi Wavy untuk melanjutkan.</p>
<a id="back" href="${href}" data-redirect="${escapeHtml(url)}">Kembali ke Wavy</a>
<small>Kalau aplikasi tidak terbuka, tutup halaman ini dengan tombol ✕ di kiri atas. Wavy akan melanjutkan login otomatis.</small></main>
<script>setTimeout(function(){location.href=document.getElementById("back").getAttribute("href")},300);</script>
</body></html>`);
};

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