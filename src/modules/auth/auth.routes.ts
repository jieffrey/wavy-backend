import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { AppEnv } from "../../middleware/auth.middleware";
import { sendOtpSchema, verifyOtpSchema } from "./auth.schema";
import { authController } from "./auth.controller";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { authService } from "./auth.service";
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

// Kembali ke klien. Web: redirect 302 biasa. App (wavy://, exp://): halaman kecil yang membuka deep link lewat
// JavaScript + tombol "Kembali ke Wavy". Chrome di Android sering tidak meneruskan redirect 302 ke skema app
// (tab browser cuma memuat terus), jadi tombol itu memastikan pengguna bisa kembali dengan satu ketukan.
const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toClient = (c: Context<AppEnv>, url: string) => {
  if (/^https?:/i.test(url)) return c.redirect(url);
  const href = escapeHtml(url);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(`<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wavy</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#fff;color:#1b1b2f}
main{text-align:center;padding:24px}a{display:inline-block;margin-top:16px;padding:14px 28px;border-radius:12px;background:#2f5bea;color:#fff;font-weight:600;text-decoration:none}</style>
</head><body><main><p>Kembali ke aplikasi Wavy…</p><a id="back" href="${href}" data-redirect="${href}">Kembali ke Wavy</a></main>
<script>location.replace(document.getElementById("back").getAttribute("href"));</script>
</body></html>`);
};

authRoutes.get("/google/start", (c) => {
  const redirect = allowedRedirect(c.req.query("redirect"));
  if (!redirect) return c.json({ error: { code: "VALIDATION_ERROR", message: "redirect is not allowed", field: "redirect" } }, 400);
  if (!googleConfigured()) return toClient(c, back(redirect, { error: "GOOGLE_NOT_CONFIGURED" }));
  const state = jwt.sign({ r: redirect, n: randomUUID(), p: "google" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
  return c.redirect(googleAuthUrl(state, googleCallbackUrl(c.req.url)));
});

authRoutes.get("/google/callback", async (c) => {
  let redirect: string | null = null;
  try {
    const payload = jwt.verify(c.req.query("state") ?? "", process.env.JWT_SECRET!) as { r?: string; p?: string };
    redirect = payload.p === "google" ? allowedRedirect(payload.r) : null;
  } catch {
    redirect = null;
  }
  if (!redirect) return c.text("Sesi login Google tidak valid atau kedaluwarsa. Silakan ulangi dari aplikasi.", 400);
  const code = c.req.query("code");
  // pengguna membatalkan di halaman Google
  if (!code) return toClient(c, back(redirect, { error: "GOOGLE_CANCELLED" }));
  const google = await exchangeGoogleCode(code, googleCallbackUrl(c.req.url)).catch(() => null);
  if (!google) return toClient(c, back(redirect, { error: "GOOGLE_FAILED" }));
  const res = await authService.loginWithGoogle(google);
  if (!res.ok) return toClient(c, back(redirect, { error: res.code ?? "GOOGLE_FAILED" }));
  return toClient(
    c,
    back(redirect, {
      token: res.data.access_token,
      profile_complete: res.data.profile_complete ? "1" : "0",
    })
  );
});

export default authRoutes;