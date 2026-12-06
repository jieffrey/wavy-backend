import { Hono } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { customerAuth } from "../../middleware/auth.middleware";
import { notificationController } from "./notification.controller";
import { respond } from "../../types/result";
import { whatsappService } from "./whatsapp.service";

const notificationRoutes = new Hono<AppEnv>();

notificationRoutes.get("/notifications", customerAuth, notificationController.list);
notificationRoutes.post("/notifications/:id/read", customerAuth, notificationController.markRead);

// "Kirim ulang ke WhatsApp" di detail order/tiket (rate limit 3x per 10 menit per order)
notificationRoutes.post("/orders/:id/whatsapp/resend", customerAuth, async (c) =>
  respond(c)(await whatsappService.resend(c.get("customerId"), Number(c.req.param("id"))))
);

export default notificationRoutes;