import { Hono } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { zv } from "../../utils/validate";
import {
  eventSchema,
  ticketCategorySchema,
  categoryActiveSchema,
  artistSchema,
  verifySchema,
  scanSchema,
  imageSchema,
  imageOrderSchema,
  termsSchema,
  lineupSchema,
} from "./backoffice.schema";
import { backofficeController as ctl } from "./backoffice.controller";

// Dipasang setelah middleware auth oleh pemanggil:
//   /api/v1/backstage/... (backstageAuth: EO & admin, data di-scope per EO)
//   /api/v1/admin/...     (adminAuth: alias lama, admin saja)
const backofficeRoutes = new Hono<AppEnv>();

// Events
backofficeRoutes.get("/events", ctl.listEvents);
backofficeRoutes.post("/events", zv(eventSchema), ctl.createEvent);
backofficeRoutes.get("/events/:id", ctl.getEvent);
backofficeRoutes.put("/events/:id", zv(eventSchema), ctl.updateEvent);
backofficeRoutes.delete("/events/:id", ctl.deleteEvent);
backofficeRoutes.post("/events/:id/close-sales", ctl.closeSales);
backofficeRoutes.post("/events/:id/reopen-sales", ctl.reopenSales);
backofficeRoutes.post("/events/:id/publish", ctl.publishEvent);

// Konten event: galeri, S&K, line up
backofficeRoutes.get("/events/:id/images", ctl.listImages);
backofficeRoutes.post("/events/:id/images", zv(imageSchema), ctl.addImage);
backofficeRoutes.put("/events/:id/images/order", zv(imageOrderSchema), ctl.reorderImages);
backofficeRoutes.delete("/event-images/:id", ctl.deleteImage);
backofficeRoutes.put("/events/:id/terms", zv(termsSchema), ctl.setTerms);
backofficeRoutes.put("/events/:id/lineup", zv(lineupSchema), ctl.setLineup);

// Pengunjung
backofficeRoutes.get("/events/:id/tickets", ctl.eventTickets);
backofficeRoutes.get("/events/:id/stats/visitors", ctl.eventVisitorStats);

// Ticket Categories
backofficeRoutes.get("/events/:id/ticket-categories", ctl.listCategories);
backofficeRoutes.post("/events/:id/ticket-categories", zv(ticketCategorySchema), ctl.createCategory);
backofficeRoutes.put("/ticket-categories/:id", zv(ticketCategorySchema), ctl.updateCategory);
backofficeRoutes.patch("/ticket-categories/:id/active", zv(categoryActiveSchema), ctl.setCategoryActive);
backofficeRoutes.delete("/ticket-categories/:id", ctl.deleteCategory);

// Artists
backofficeRoutes.get("/artists", ctl.listArtists);
backofficeRoutes.post("/artists", zv(artistSchema), ctl.createArtist);
backofficeRoutes.put("/artists/:id", zv(artistSchema), ctl.updateArtist);
backofficeRoutes.delete("/artists/:id", ctl.deleteArtist);

// Dashboard
backofficeRoutes.get("/dashboard", ctl.dashboard);
backofficeRoutes.get("/dashboard/sales", ctl.salesSeries);

// Orders (GET /admin/orders/recent ada di admin.routes dan didaftarkan lebih dulu)
backofficeRoutes.get("/orders", ctl.listOrders);
backofficeRoutes.get("/orders/:id", ctl.getOrder);
backofficeRoutes.post("/orders/:id/verify", zv(verifySchema), ctl.verifyOrder);
backofficeRoutes.post("/orders/:id/refund", ctl.refundOrder);
backofficeRoutes.post("/scan/validate", zv(scanSchema), ctl.scanValidate);

export default backofficeRoutes;
