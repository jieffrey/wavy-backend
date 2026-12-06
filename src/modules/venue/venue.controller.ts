import type { Context } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { venueService } from "./venue.service";
import type { VenueMappingInput } from "./venue.schema";

type C = Context<AppEnv>;
const id = (c: C) => Number(c.req.param("id"));

export const venueController = {
  publicVenue: async (c: C) => respond(c)(await venueService.publicVenue(id(c))),
  listTemplates: async (c: C) => respond(c)(await venueService.listTemplates()),
  getMapping: async (c: C) => respond(c)(await venueService.getMapping(c.get("actor"), id(c))),
  setMapping: async (c: C) => respond(c)(await venueService.setMapping(c.get("actor"), id(c), validBody<VenueMappingInput>(c))),
};
