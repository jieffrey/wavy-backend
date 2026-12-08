import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { fail, respond } from "../../types/result";
import { EVENT_SORTS, organizerService } from "./organizer.service";

// Publik (tanpa login):
//   GET /api/v1/organizers/:key                 profil EO (key = slug atau id)
//   GET /api/v1/organizers/:key/events          ?tab=active|past&sort=start_asc|start_desc|name_asc|name_desc&page=1&limit=12
const organizerRoutes = new Hono<AppEnv>();

const keyOk = (k: string) => /^[a-z0-9-]{1,40}$/i.test(k);

const eventsQuery = z.object({
  tab: z.enum(["active", "past"]).default("active"),
  sort: z.enum(EVENT_SORTS as [string, ...string[]]).default("start_asc"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});

organizerRoutes.get("/organizers/:key", async (c) => {
  const key = c.req.param("key");
  if (!keyOk(key)) return respond(c)(fail(404, "organizer not found"));
  return respond(c)(await organizerService.profile(key));
});

organizerRoutes.get("/organizers/:key/events", async (c) => {
  const key = c.req.param("key");
  if (!keyOk(key)) return respond(c)(fail(404, "organizer not found"));
  const parsed = eventsQuery.safeParse(c.req.query());
  if (!parsed.success) return respond(c)(fail(400, "invalid query", "VALIDATION_ERROR"));
  const q = parsed.data as { tab: "active" | "past"; sort: (typeof EVENT_SORTS)[number]; page: number; limit: number };
  return respond(c)(await organizerService.events(key, q));
});

export default organizerRoutes;
