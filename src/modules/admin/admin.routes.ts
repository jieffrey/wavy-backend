import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { AppEnv } from "../../middleware/auth.middleware";
import { adminAuth } from "../../middleware/auth.middleware";
import { adminLoginSchema } from "./admin.schema";
import { adminController } from "./admin.controller";
import backofficeRoutes from "../backoffice/backoffice.routes";
import { z } from "zod";
import { respond, validBody, fail } from "../../types/result";
import { zv } from "../../utils/validate";
import { organizersService } from "./organizers.service";
import { adminService } from "./admin.service";
import { financeService } from "../backstage/finance.service";
import { isDocKind, sendDocument } from "../backstage/finance.routes";
import { legalReviewSchema } from "../backstage/finance.schema";

const adminRoutes = new Hono<AppEnv>();

adminRoutes.post(
  "/login",
  zValidator<typeof adminLoginSchema, "json", AppEnv, string>("json", adminLoginSchema),
  adminController.login
);

adminRoutes.use("*", adminAuth);

adminRoutes.get("/me", adminController.me);
adminRoutes.get("/stats", adminController.stats);
adminRoutes.get("/stats/daily", adminController.dailyStats);
adminRoutes.get("/stats/top-events", adminController.topEvents);
adminRoutes.get("/orders/recent", adminController.recentOrders);
adminRoutes.get("/customers", adminController.listCustomers);

// ---------- Verifikasi EO, Pengguna, Dashboard platform (PLAN-v3 §3.3) ----------
const reasonSchema = z.object({ reason: z.string().trim().min(3, "must be at least 3 characters").max(500) });
const organizerId = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : null);
const ORG_STATUSES = ["pending", "active", "rejected", "suspended"];

adminRoutes.get("/organizers", async (c) => {
  const status = c.req.query("status") || undefined;
  if (status && !ORG_STATUSES.includes(status)) return respond(c)(fail(400, "invalid status", "VALIDATION_ERROR"));
  return respond(c)(await organizersService.list(status, c.req.query("q") || undefined));
});
adminRoutes.get("/organizers/:id", async (c) => {
  const id = organizerId(c.req.param("id"));
  return respond(c)(id === null ? fail(404, "organizer not found") : await organizersService.get(id));
});
for (const action of ["approve", "unsuspend"] as const) {
  adminRoutes.post(`/organizers/:id/${action}`, async (c) => {
    const id = organizerId(c.req.param("id"));
    if (id === null) return respond(c)(fail(404, "organizer not found"));
    return respond(c)(await organizersService.decide(c.get("adminId"), id, action));
  });
}
for (const action of ["reject", "suspend"] as const) {
  adminRoutes.post(`/organizers/:id/${action}`, zv(reasonSchema), async (c) => {
    const id = organizerId(c.req.param("id"));
    if (id === null) return respond(c)(fail(404, "organizer not found"));
    const { reason } = validBody<z.output<typeof reasonSchema>>(c);
    return respond(c)(await organizersService.decide(c.get("adminId"), id, action, reason));
  });
}

// Informasi Legal EO: admin membaca, mengunduh dokumen, dan memutuskan Terverifikasi / Perlu Perbaikan
adminRoutes.get("/organizers/:id/legal", async (c) => {
  const id = organizerId(c.req.param("id"));
  return respond(c)(id === null ? fail(404, "organizer not found") : await financeService.legalForAdmin(id));
});
adminRoutes.get("/organizers/:id/legal/documents/:kind", async (c) => {
  const id = organizerId(c.req.param("id"));
  const kind = c.req.param("kind");
  if (id === null || !isDocKind(kind)) return respond(c)(fail(404, "document not found"));
  return sendDocument(c, await financeService.documentForAdmin(id, kind));
});
adminRoutes.post("/organizers/:id/legal/review", zv(legalReviewSchema), async (c) => {
  const id = organizerId(c.req.param("id"));
  if (id === null) return respond(c)(fail(404, "organizer not found"));
  const { decision, note } = validBody<z.output<typeof legalReviewSchema>>(c);
  return respond(c)(await financeService.reviewLegal(c.get("adminId"), id, decision, note));
});

adminRoutes.get("/users", async (c) => {
  const type = c.req.query("type") ?? "customer";
  if (type !== "organizer" && type !== "customer" && type !== "staff")
    return respond(c)(fail(400, "type must be organizer, customer, or staff", "VALIDATION_ERROR"));
  return respond(c)(await organizersService.users(type, c.req.query("q") || undefined));
});

// Dashboard platform: KPI /stats + jumlah EO per status & staff aktif
adminRoutes.get("/platform/stats", async (c) => {
  const base = await adminService.stats();
  if (!base.ok) return respond(c)(base);
  return c.json({ ...base.data, ...(await organizersService.counts()) });
});

// event, kategori tiket, artis, order, scan, dashboard (dulu Creator Studio EO)
adminRoutes.route("/", backofficeRoutes);

export default adminRoutes;