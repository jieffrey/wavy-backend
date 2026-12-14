import type { Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { errorBody, respond, validBody } from "../../types/result";
import { backofficeService, type EventTab } from "./backoffice.service";
import type {
  eventSchema,
  ticketCategorySchema,
  categoryActiveSchema,
  artistSchema,
  verifySchema,
  refundHandledSchema,
  scanSchema,
  imageSchema,
  imageOrderSchema,
  termsSchema,
  seatmapSchema,
  lineupSchema,
} from "./backoffice.schema";

type C = Context<AppEnv>;
const id = (c: C) => Number(c.req.param("id"));
const actor = (c: C) => c.get("actor");

// query angka opsional: kosong -> undefined, bukan bilangan bulat -> null
const optionalInt = (raw: string | undefined) => {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
};
const badQuery = (c: C, name: string) => c.json(errorBody(`${name} must be an integer`, "VALIDATION_ERROR"), 400);

// filter ?organizer_id= hanya berarti untuk admin; EO selalu dibatasi dirinya di service
const organizerQuery = (c: C) => optionalInt(c.req.query("organizer_id"));

const TABS: EventTab[] = ["upcoming", "ended", "draft"];

export const backofficeController = {
  // Events
  listEvents: async (c: C) => {
    const organizerId = organizerQuery(c);
    if (organizerId === null) return badQuery(c, "organizer_id");
    const tab = c.req.query("tab") as EventTab | undefined;
    if (tab && !TABS.includes(tab)) return c.json(errorBody("tab must be upcoming, ended, or draft", "VALIDATION_ERROR"), 400);
    return respond(c)(await backofficeService.listEvents(actor(c), { tab, q: c.req.query("q") || undefined, organizerId }));
  },
  getEvent: async (c: C) => respond(c)(await backofficeService.getEvent(actor(c), id(c))),
  createEvent: async (c: C) =>
    respond(c)(await backofficeService.createEvent(actor(c), validBody<z.output<typeof eventSchema>>(c)), 201),
  updateEvent: async (c: C) =>
    respond(c)(await backofficeService.updateEvent(actor(c), id(c), validBody<z.output<typeof eventSchema>>(c))),
  deleteEvent: async (c: C) => respond(c)(await backofficeService.deleteEvent(actor(c), id(c))),
  closeSales: async (c: C) => respond(c)(await backofficeService.closeSales(actor(c), id(c))),
  reopenSales: async (c: C) => respond(c)(await backofficeService.reopenSales(actor(c), id(c))),
  publishEvent: async (c: C) => respond(c)(await backofficeService.publishEvent(actor(c), id(c))),

  // Konten event
  listImages: async (c: C) => respond(c)(await backofficeService.listImages(actor(c), id(c))),
  addImage: async (c: C) =>
    respond(c)(await backofficeService.addImage(actor(c), id(c), validBody<z.output<typeof imageSchema>>(c).url), 201),
  deleteImage: async (c: C) => respond(c)(await backofficeService.deleteImage(actor(c), id(c))),
  reorderImages: async (c: C) =>
    respond(c)(await backofficeService.reorderImages(actor(c), id(c), validBody<z.output<typeof imageOrderSchema>>(c).ids)),
  setTerms: async (c: C) =>
    respond(c)(await backofficeService.setTerms(actor(c), id(c), validBody<z.output<typeof termsSchema>>(c).terms)),
  setSeatmap: async (c: C) =>
    respond(c)(await backofficeService.setSeatmap(actor(c), id(c), validBody<z.output<typeof seatmapSchema>>(c))),
  setLineup: async (c: C) =>
    respond(c)(await backofficeService.setLineup(actor(c), id(c), validBody<z.output<typeof lineupSchema>>(c).artist_ids)),

  // Ticket Categories
  listCategories: async (c: C) => respond(c)(await backofficeService.listCategories(actor(c), id(c))),
  createCategory: async (c: C) =>
    respond(c)(await backofficeService.createCategory(actor(c), id(c), validBody<z.output<typeof ticketCategorySchema>>(c)), 201),
  updateCategory: async (c: C) =>
    respond(c)(await backofficeService.updateCategory(actor(c), id(c), validBody<z.output<typeof ticketCategorySchema>>(c))),
  setCategoryActive: async (c: C) =>
    respond(c)(
      await backofficeService.setCategoryActive(actor(c), id(c), validBody<z.output<typeof categoryActiveSchema>>(c).is_active)
    ),
  deleteCategory: async (c: C) => respond(c)(await backofficeService.deleteCategory(actor(c), id(c))),

  // Artists
  listArtists: async (c: C) => {
    const organizerId = organizerQuery(c);
    if (organizerId === null) return badQuery(c, "organizer_id");
    return respond(c)(await backofficeService.listArtists(actor(c), organizerId));
  },
  createArtist: async (c: C) =>
    respond(c)(await backofficeService.createArtist(actor(c), validBody<z.output<typeof artistSchema>>(c)), 201),
  updateArtist: async (c: C) =>
    respond(c)(await backofficeService.updateArtist(actor(c), id(c), validBody<z.output<typeof artistSchema>>(c))),
  deleteArtist: async (c: C) => respond(c)(await backofficeService.deleteArtist(actor(c), id(c))),

  // Dashboard (opsional ?event_id= untuk satu event, ?organizer_id= untuk admin)
  dashboard: async (c: C) => {
    const eventId = optionalInt(c.req.query("event_id"));
    if (eventId === null) return badQuery(c, "event_id");
    const organizerId = organizerQuery(c);
    if (organizerId === null) return badQuery(c, "organizer_id");
    return respond(c)(await backofficeService.dashboard(actor(c), { eventId, organizerId }));
  },
  salesSeries: async (c: C) => {
    const rawDays = optionalInt(c.req.query("days"));
    const days = rawDays === undefined ? 30 : rawDays;
    if (days === null || days < 1 || days > 365)
      return c.json(errorBody("days must be an integer between 1 and 365", "VALIDATION_ERROR"), 400);
    const eventId = optionalInt(c.req.query("event_id"));
    if (eventId === null) return badQuery(c, "event_id");
    const organizerId = organizerQuery(c);
    if (organizerId === null) return badQuery(c, "organizer_id");
    return respond(c)(await backofficeService.salesSeries(actor(c), days, { eventId, organizerId }));
  },

  // Pengunjung
  eventTickets: async (c: C) => respond(c)(await backofficeService.eventTickets(actor(c), id(c), c.req.query("q") || undefined)),
  eventVisitorStats: async (c: C) => respond(c)(await backofficeService.eventVisitorStats(actor(c), id(c))),

  // Orders
  listOrders: async (c: C) => {
    const eventId = optionalInt(c.req.query("event_id"));
    if (eventId === null) return badQuery(c, "event_id");
    const organizerId = organizerQuery(c);
    if (organizerId === null) return badQuery(c, "organizer_id");
    const status = c.req.query("status") || undefined;
    return respond(c)(
      await backofficeService.listOrders(actor(c), { status, eventId, organizerId, q: c.req.query("q") || undefined })
    );
  },
  getOrder: async (c: C) => {
    if (!Number.isInteger(id(c))) return c.json({ error: "order not found" }, 404);
    return respond(c)(await backofficeService.getOrder(actor(c), id(c)));
  },
  verifyOrder: async (c: C) => {
    const { approve } = validBody<z.output<typeof verifySchema>>(c);
    return respond(c)(await backofficeService.verifyOrder(actor(c), id(c), approve));
  },
  refundOrder: async (c: C) => respond(c)(await backofficeService.refundOrder(actor(c), id(c))),
  refundHandled: async (c: C) => {
    const body = validBody<z.output<typeof refundHandledSchema>>(c);
    return respond(c)(await backofficeService.refundHandled(actor(c), id(c), body));
  },

  scanValidate: async (c: C) => respond(c)(await backofficeService.scanValidate(actor(c), validBody<z.output<typeof scanSchema>>(c))),
};
