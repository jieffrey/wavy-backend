import type { Context } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { venueService } from "./venue.service";
import type { SeatHoldInput, VenueMappingInput } from "./venue.schema";
import { seatService } from "./seat.service";
import { parsePositiveId } from "../../utils/id";

type C = Context<AppEnv>;
const id = (c: C) => Number(c.req.param("id"));
// id event dari path: bukan bilangan bulat positif = 404 (bukan 500)
const withEvent = (fn: (c: C, eventId: number) => Promise<Response>) => async (c: C) => {
  const eventId = parsePositiveId(c.req.param("id"));
  return eventId === null ? c.json({ error: "concert not found" }, 404) : fn(c, eventId);
};

export const venueController = {
  publicVenue: withEvent(async (c, e) => respond(c)(await venueService.publicVenue(e))),
  seatStatus: withEvent(async (c, e) => {
    const section = c.req.query("section") ?? "";
    if (!/^[A-Za-z0-9-]{1,20}$/.test(section))
      return c.json({ error: { code: "VALIDATION_ERROR", message: "section is required", field: "section" } }, 400);
    return respond(c)(await seatService.status(e, section));
  }),
  seatStatusAll: withEvent(async (c, e) => respond(c)(await seatService.statusAll(e))),
  myHold: withEvent(async (c, e) => respond(c)(await seatService.myHold(c.get("customerId"), e))),
  hold: withEvent(async (c, e) =>
    respond(c)(await seatService.hold(c.get("customerId"), e, validBody<SeatHoldInput>(c).seats))
  ),
  release: withEvent(async (c, e) => respond(c)(await seatService.release(c.get("customerId"), e))),
  listTemplates: async (c: C) => respond(c)(await venueService.listTemplates()),
  getMapping: async (c: C) => respond(c)(await venueService.getMapping(c.get("actor"), id(c))),
  setMapping: async (c: C) => respond(c)(await venueService.setMapping(c.get("actor"), id(c), validBody<VenueMappingInput>(c))),
};
