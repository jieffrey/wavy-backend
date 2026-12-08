import { Hono } from "hono";
import { cors } from "hono/cors";
import authRoutes from "./modules/auth/auth.routes";
import customerRoutes from "./modules/customer/customer.routes";
import concertRoutes from "./modules/concert/concert.routes";
import ticketRoutes from "./modules/ticket/ticket.routes";
import reviewRoutes from "./modules/review/review.routes";
import favoriteRoutes from "./modules/favorite/favorite.routes";
import notificationRoutes from "./modules/notification/notification.routes";
import homepageRoutes from "./modules/homepage/homepage.routes";
import adminRoutes from "./modules/admin/admin.routes";
import paymentRoutes from "./modules/payment/payment.routes";
import { backstageAccountRoutes, organizerAuthRoutes } from "./modules/backstage/account.routes";
import backofficeRoutes from "./modules/backoffice/backoffice.routes";
import uploadRoutes from "./modules/upload/upload.routes";
import financeRoutes from "./modules/backstage/finance.routes";
import profileRoutes from "./modules/backstage/profile.routes";
import organizerRoutes from "./modules/organizer/organizer.routes";
import { venueBackstageRoutes, venuePublicRoutes } from "./modules/venue/venue.routes";
import { backstageStaffRoutes, staffRoutes } from "./modules/staff/staff.routes";
import { backstageAuth, type AppEnv } from "./middleware/auth.middleware";
import { paymentMode } from "./utils/payment-mode";
import { startReminderJob } from "./jobs/reminder-job";

if (!process.env.TICKET_SIGNING_KEY)
  console.warn("[wavy] TICKET_SIGNING_KEY belum di-set: tiket tidak bisa diterbitkan. Jalankan bun scripts/gen-ticket-key.ts");

console.log(`[wavy] PAYMENT_MODE=${paymentMode()}`);
startReminderJob(); // pengingat event H-1 (WA / email), tiap jam

const app = new Hono();

app.use(
  "*",
  cors({
    origin: ["http://localhost:3000", "http://localhost:3001"],
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["POST", "GET", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  }),
);

app.get("/health", (c) => c.json({ status: "ok" }));

app.route("/api/v1/auth/organizer", organizerAuthRoutes);
app.route("/api/v1/auth", authRoutes);
app.route("/api/v1", customerRoutes);
app.route("/api/v1", concertRoutes);
app.route("/api/v1", venuePublicRoutes);
app.route("/api/v1", ticketRoutes);
app.route("/api/v1", reviewRoutes);
app.route("/api/v1", favoriteRoutes);
app.route("/api/v1", notificationRoutes);
app.route("/api/v1", homepageRoutes);
app.route("/api/v1", organizerRoutes); // profil publik Event Creator
app.route("/api/v1/backstage", backstageAccountRoutes); // /login publik, /me* dengan backstageAuth

// Backstage EO & admin: semua data di-scope per EO di service (PLAN-v3 §3.2)
const backstage = new Hono<AppEnv>();
backstage.use("*", backstageAuth);
backstage.route("/", backofficeRoutes);
backstage.route("/", uploadRoutes);
backstage.route("/", venueBackstageRoutes);
backstage.route("/", backstageStaffRoutes);
backstage.route("/", financeRoutes); // Rekening & Informasi Legal EO
backstage.route("/", profileRoutes); // Pengaturan Akun EO (profil publik) & Tier Saya
app.route("/api/v1/backstage", backstage);
app.route("/api/v1/staff", staffRoutes); // app mobile petugas gate
app.route("/api/v1/admin", adminRoutes);
app.route("/api/v1", paymentRoutes);

export default {
  port: Number(process.env.PORT) || 1420,
  fetch: app.fetch,
};
