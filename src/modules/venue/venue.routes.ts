import { Hono } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { zv } from "../../utils/validate";
import { venueController as ctl } from "./venue.controller";
import { venueMappingSchema } from "./venue.schema";

// publik: /api/v1/concerts/:id/venue
export const venuePublicRoutes = new Hono<AppEnv>();
venuePublicRoutes.get("/concerts/:id/venue", ctl.publicVenue);

// Backstage (dipasang di router /backstage yang sudah memakai backstageAuth; scope EO di service lewat eventFor)
export const venueBackstageRoutes = new Hono<AppEnv>();
venueBackstageRoutes.get("/venue-templates", ctl.listTemplates);
venueBackstageRoutes.get("/events/:id/venue", ctl.getMapping);
venueBackstageRoutes.put("/events/:id/venue", zv(venueMappingSchema), ctl.setMapping);
