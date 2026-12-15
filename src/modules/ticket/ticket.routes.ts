import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { customerAuth } from "../../middleware/auth.middleware";
import { ticketController } from "./ticket.controller";
import { transferSchema } from "./ticket.schema";
import { publicKeys } from "../../utils/ticket-signing";

const ticketRoutes = new Hono<AppEnv>();

// publik: public key Ed25519 untuk verifikasi QR offline di app staff (didaftarkan sebelum /tickets/:id)
ticketRoutes.get("/tickets/public-key", (c) => c.json({ keys: publicKeys() }));
ticketRoutes.get("/tickets", customerAuth, ticketController.list);
// Aktivitas Tiket (mobile): pembelian + transfer keluar/masuk
ticketRoutes.get("/me/ticket-activities", customerAuth, ticketController.activities);
ticketRoutes.get("/tickets/:id", customerAuth, ticketController.get);
ticketRoutes.post(
  "/tickets/:id/transfer",
  customerAuth,
  zValidator<typeof transferSchema, "json", AppEnv, string>("json", transferSchema),
  ticketController.transfer
);

export default ticketRoutes;