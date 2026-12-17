import { Hono } from "hono";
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

authRoutes.get("/google/start", (c) => {
  const redirect = allowedRedirect(c.req.query("redirect"));
  if (!redirect) return c.json({ error: { code: "VALIDATION_ERROR", message: "redirect is not allowed", field: "redirect" } }, 400);
  if (!googleConfigured()) return c.redirect(back(redirect, { error: "GOOGLE_NOT_CONFIGURED" }));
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
  if (!code) return c.redirect(back(redirect, { error: "GOOGLE_CANCELLED" }));
  const google = await exchangeGoogleCode(code, googleCallbackUrl(c.req.url)).catch(() => null);
  if (!google) return c.redirect(back(redirect, { error: "GOOGLE_FAILED" }));
  const res = await authService.loginWithGoogle(google);
  if (!res.ok) return c.redirect(back(redirect, { error: res.code ?? "GOOGLE_FAILED" }));
  return c.redirect(
    back(redirect, {
      token: res.data.access_token,
      profile_complete: res.data.profile_complete ? "1" : "0",
    })
  );
});

export default authRoutes;