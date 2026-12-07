import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { customerAuth } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { zv } from "../../utils/validate";
import { paymentMode, SIMULATED_METHODS, type PaymentMode } from "../../utils/payment-mode";
import { paymentService } from "./payment.service";

const simulateSchema = z.object({ method: z.enum(SIMULATED_METHODS).default("va_bca") });

// Factory supaya test bisa membangun router untuk mode tertentu; app memakai PAYMENT_MODE saat start.
export function createPaymentRoutes(mode: PaymentMode = paymentMode()) {
  const paymentRoutes = new Hono<AppEnv>();

  paymentRoutes.get("/payments/config", (c) => respond(c)(paymentService.config()));

  paymentRoutes.post("/orders/:id/pay", customerAuth, async (c) =>
    respond(c)(await paymentService.pay(c.get("customerId"), Number(c.req.param("id"))))
  );

  // Instruksi bayar tersimpan (QR / VA / link Midtrans) + status order; tidak membuat transaksi
  paymentRoutes.get("/orders/:id/payment", customerAuth, async (c) =>
    respond(c)(await paymentService.details(c.get("customerId"), Number(c.req.param("id"))))
  );

  // Cek status ke Midtrans (GET /v2/{order_id}/status): dipanggil klien saat customer kembali ke halaman
  // order, karena webhook tidak sampai ke localhost.
  paymentRoutes.get("/orders/:id/payment-status", customerAuth, async (c) =>
    respond(c)(await paymentService.status(c.get("customerId"), Number(c.req.param("id"))))
  );

  // Webhook Midtrans (Payment Notification URL). Tanpa auth: keaslian dicek lewat signature_key.
  paymentRoutes.post("/payments/midtrans/notification", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return respond(c)(await paymentService.notification(body));
  });

  // Hanya ada di mode simulasi; di mode midtrans route ini tidak terdaftar (404).
  if (mode === "simulation") {
    paymentRoutes.post("/payments/:orderId/simulate", customerAuth, zv(simulateSchema), async (c) => {
      const { method } = validBody<z.output<typeof simulateSchema>>(c);
      return respond(c)(await paymentService.simulate(c.get("customerId"), Number(c.req.param("orderId")), method));
    });
  }

  return paymentRoutes;
}

export default createPaymentRoutes();
