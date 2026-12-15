import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { AppEnv } from "../../middleware/auth.middleware";
import { customerAuth } from "../../middleware/auth.middleware";
import { errorBody, respond, validBody } from "../../types/result";
import { uploadService } from "../upload/upload.service";
import { completeProfileSchema, createOrderSchema, deactivateSchema, deactivateVerifySchema, preferencesSchema, profileSchema } from "./customer.schema";
import { deactivationService } from "./deactivation.service";
import { customerService } from "./customer.service";
import type { z } from "zod";
import { customerController } from "./customer.controller";

const customerRoutes = new Hono<AppEnv>();

customerRoutes.post(
  "/orders",
  customerAuth,
  // 400 dengan bentuk { error: { code, message } } seperti aturan bisnis lain,
  // bukan ZodError mentah. Masalah quantity diprioritaskan karena paling sering dari UI.
  zValidator<typeof createOrderSchema, "json", AppEnv, string>("json", createOrderSchema, (result, c) => {
    if (result.success) return;
    const issues = result.error.issues;
    const qty = issues.find((i) => i.path[0] === "quantity");
    if (qty) return c.json(errorBody(qty.message, "INVALID_QUANTITY"), 400);
    const first = issues[0];
    const field = first?.path.join(".");
    // field = path field pertama yang salah (mis. "holders.1.id_number") untuk pesan inline di klien
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  customerController.createOrder
);

// didaftarkan sebelum /orders/:id supaya "history" tidak tertelan route param
customerRoutes.get("/orders/history", customerAuth, customerController.history);
customerRoutes.get("/orders/:id", customerAuth, customerController.getOrder);
customerRoutes.post("/orders/:id/cancel", customerAuth, customerController.cancelOrder);

customerRoutes.get("/me", customerAuth, customerController.profile);
// prefill form checkout: satu-satunya respons yang memuat NIK utuh (milik customer itu sendiri)
customerRoutes.get("/me/checkout-profile", customerAuth, customerController.checkoutProfile);
customerRoutes.patch(
  "/me",
  customerAuth,
  // 400 { error: { code: "VALIDATION_ERROR", message, field } } supaya pesan per field terbaca di klien
  zValidator<typeof profileSchema, "json", AppEnv, string>("json", profileSchema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  customerController.updateProfile
);
// Lengkapi Profil (akun baru, mobile): data wajib + persetujuan; status lengkap diisi server
customerRoutes.post(
  "/me/complete-profile",
  customerAuth,
  zValidator<typeof completeProfileSchema, "json", AppEnv, string>("json", completeProfileSchema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : first?.message ?? "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  async (c) => {
    const body = validBody<z.output<typeof completeProfileSchema>>(c);
    return respond(c)(await customerService.completeProfile(c.get("customerId"), body));
  }
);
customerRoutes.get("/me/level", customerAuth, customerController.level);
// halaman Pengaturan: notifikasi (WA/email × pesanan/pengingat) dan tampilan (tema, bahasa, sidebar)
customerRoutes.get("/me/preferences", customerAuth, customerController.preferences);
customerRoutes.patch(
  "/me/preferences",
  customerAuth,
  zValidator<typeof preferencesSchema, "json", AppEnv, string>("json", preferencesSchema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : first?.message ?? "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  customerController.updatePreferences
);
// tanda tangan upload foto profil ke Cloudinary (file dikirim langsung dari browser; secret tetap di server)
// Hapus Akun (mobile): verifikasi OTP email akun -> confirm_token -> nonaktifkan. Detail di deactivation.service.ts.
customerRoutes.post(
  "/me/deactivate/verify",
  customerAuth,
  zValidator<typeof deactivateVerifySchema, "json", AppEnv, string>("json", deactivateVerifySchema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  async (c) => {
    const body = validBody<z.output<typeof deactivateVerifySchema>>(c);
    return respond(c)(await deactivationService.verify(c.get("customerId"), body.email, body.code));
  }
);
customerRoutes.post(
  "/me/deactivate",
  customerAuth,
  zValidator<typeof deactivateSchema, "json", AppEnv, string>("json", deactivateSchema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  }),
  async (c) => {
    const body = validBody<z.output<typeof deactivateSchema>>(c);
    return respond(c)(await deactivationService.deactivate(c.get("customerId"), body.confirm_token));
  }
);
customerRoutes.post("/me/avatar/sign", customerAuth, (c) => respond(c)(uploadService.sign("avatar")));

export default customerRoutes;