import { Hono } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { zv } from "../../utils/validate";
import { venueController as ctl } from "./venue.controller";
import { venueMappingSchema, seatHoldSchema } from "./venue.schema";
import { customerAuth } from "../../middleware/auth.middleware";

// publik: /api/v1/concerts/:id/venue
export const venuePublicRoutes = new Hono<AppEnv>();
venuePublicRoutes.get("/concerts/:id/venue", ctl.publicVenue);
// kursi bernomor: status ringan per section (publik), hold milik customer (10 menit)
venuePublicRoutes.get("/concerts/:id/seats", ctl.seatStatus);
venuePublicRoutes.get("/concerts/:id/seats/status", ctl.seatStatusAll);
venuePublicRoutes.get("/concerts/:id/seats/hold", customerAuth, ctl.myHold);
venuePublicRoutes.post("/concerts/:id/seats/hold", customerAuth, zv(seatHoldSchema), ctl.hold);
venuePublicRoutes.delete("/concerts/:id/seats/hold", customerAuth, ctl.release);

// Backstage (dipasang di router /backstage yang sudah memakai backstageAuth; scope EO di service lewat eventFor)
export const venueBackstageRoutes = new Hono<AppEnv>();
venueBackstageRoutes.get("/venue-templates", ctl.listTemplates);
venueBackstageRoutes.get("/events/:id/venue", ctl.getMapping);
venueBackstageRoutes.put("/events/:id/venue", zv(venueMappingSchema), ctl.setMapping);
