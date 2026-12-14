import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { staffAuth, staffSyncAuth } from "../../middleware/auth.middleware";
import { fail, respond, validBody } from "../../types/result";
import { zv } from "../../utils/validate";
import { password } from "../backstage/account.schema";
import { staffService } from "./staff.service";
import { staffAdminService } from "./staff-admin.service";

const email = z.string().trim().toLowerCase().email();
const name = z.string().trim().min(2, "must be at least 2 characters").max(80);
const intParam = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : NaN);

// ---------------------------------------------------------------------------
// /api/v1/staff — mode petugas (app mobile offline + web online)
// ---------------------------------------------------------------------------
const loginSchema = z.object({ email, password: z.string().min(1) });
const syncSchema = z.object({
  device_id: z.string().trim().min(1).max(64),
  scans: z
    .array(
      z.object({
        client_scan_id: z.string().uuid(),
        ticket_code: z.string().trim().toUpperCase().min(1).max(64),
        event_id: z.number().int().positive(),
        scanned_at: z.string().datetime({ offset: true }),
      })
    )
    .min(1)
    .max(500),
});
const scanSchema = z
  .object({
    qr_code: z.string().max(2000).optional(),
    code: z.string().trim().toUpperCase().max(32).optional(),
  })
  .refine((s) => !!s.qr_code || !!s.code, { message: "qr_code or code is required", path: ["qr_code"] });
const nameSchema = z.object({ name });
const passwordSchema = z.object({ current_password: z.string().min(1), new_password: password });

export const staffRoutes = new Hono<AppEnv>();

staffRoutes.post("/login", zv(loginSchema), async (c) => {
  const body = validBody<z.output<typeof loginSchema>>(c);
  return respond(c)(await staffService.login(body.email, body.password));
});
staffRoutes.post("/sync", staffSyncAuth, zv(syncSchema), async (c) => {
  const body = validBody<z.output<typeof syncSchema>>(c);
  return respond(c)(await staffService.sync(c.get("staff"), body.device_id, body.scans));
});
staffRoutes.get("/me", staffAuth, async (c) => respond(c)(await staffService.me(c.get("staff"))));
staffRoutes.patch("/me", staffAuth, zv(nameSchema), async (c) =>
  respond(c)(await staffService.updateName(c.get("staff"), validBody<z.output<typeof nameSchema>>(c).name))
);
staffRoutes.post("/me/password", staffAuth, zv(passwordSchema), async (c) => {
  const body = validBody<z.output<typeof passwordSchema>>(c);
  return respond(c)(await staffService.changePassword(c.get("staff"), body.current_password, body.new_password));
});
staffRoutes.get("/events", staffAuth, async (c) => respond(c)(await staffService.events(c.get("staff"))));
staffRoutes.get("/events/:id/manifest", staffAuth, async (c) =>
  respond(c)(await staffService.manifest(c.get("staff"), intParam(c.req.param("id"))))
);
staffRoutes.get("/events/:id/stats", staffAuth, async (c) =>
  respond(c)(await staffService.stats(c.get("staff"), intParam(c.req.param("id"))))
);
// mode staff web (online): scan diputuskan server saat itu juga + riwayat scan staff
staffRoutes.post("/events/:id/scan", staffAuth, zv(scanSchema), async (c) =>
  respond(c)(await staffService.scanOnline(c.get("staff"), intParam(c.req.param("id")), validBody<z.output<typeof scanSchema>>(c)))
);
staffRoutes.get("/scans", staffAuth, async (c) => {
  const raw = c.req.query("event_id");
  const eventId = raw ? intParam(raw) : undefined;
  if (Number.isNaN(eventId)) return respond(c)(fail(400, "event_id must be an integer", "VALIDATION_ERROR"));
  return respond(c)(await staffService.scans(c.get("staff"), eventId));
});

// ---------------------------------------------------------------------------
// /api/v1/backstage — menu Staff (EO & admin), dipasang di router backstage (sudah backstageAuth)
// ---------------------------------------------------------------------------
const createSchema = z.object({ name, email, password, organizer_id: z.number().int().positive().optional() });
const updateSchema = z.object({ name: name.optional(), password: password.optional(), is_active: z.boolean().optional() });
const assignSchema = z.object({ staff_ids: z.array(z.number().int().positive()).max(100) });

export const backstageStaffRoutes = new Hono<AppEnv>();

backstageStaffRoutes.get("/staff", async (c) => {
  const raw = c.req.query("organizer_id");
  const organizerId = raw ? intParam(raw) : undefined;
  if (Number.isNaN(organizerId)) return respond(c)(fail(400, "organizer_id must be an integer", "VALIDATION_ERROR"));
  return respond(c)(await staffAdminService.list(c.get("actor"), organizerId));
});
backstageStaffRoutes.post("/staff", zv(createSchema), async (c) =>
  respond(c)(await staffAdminService.create(c.get("actor"), validBody<z.output<typeof createSchema>>(c)), 201)
);
backstageStaffRoutes.patch("/staff/:id", zv(updateSchema), async (c) =>
  respond(c)(await staffAdminService.update(c.get("actor"), intParam(c.req.param("id")), validBody<z.output<typeof updateSchema>>(c)))
);
backstageStaffRoutes.delete("/staff/:id", async (c) =>
  respond(c)(await staffAdminService.remove(c.get("actor"), intParam(c.req.param("id"))))
);
backstageStaffRoutes.get("/events/:id/staff", async (c) =>
  respond(c)(await staffAdminService.eventStaff(c.get("actor"), intParam(c.req.param("id"))))
);
backstageStaffRoutes.put("/events/:id/staff", zv(assignSchema), async (c) =>
  respond(c)(
    await staffAdminService.setEventStaff(c.get("actor"), intParam(c.req.param("id")), validBody<z.output<typeof assignSchema>>(c).staff_ids)
  )
);
backstageStaffRoutes.get("/events/:id/scan-conflicts", async (c) =>
  respond(c)(await staffAdminService.conflicts(c.get("actor"), intParam(c.req.param("id"))))
);
backstageStaffRoutes.get("/events/:id/stats/checkin", async (c) =>
  respond(c)(await staffAdminService.checkinStats(c.get("actor"), intParam(c.req.param("id"))))
);
