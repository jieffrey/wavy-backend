import { Hono } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { backstageAuth } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { zv } from "../../utils/validate";
import { accountService } from "./account.service";
import {
  backstageLoginSchema,
  changePasswordSchema,
  organizerRegisterSchema,
  organizerResendSchema,
  organizerVerifySchema,
  updateAccountSchema,
} from "./account.schema";

// /api/v1/auth/organizer/* — pendaftaran EO 2 tahap (publik)
export const organizerAuthRoutes = new Hono<AppEnv>();

organizerAuthRoutes.post("/register", zv(organizerRegisterSchema), async (c) =>
  respond(c)(await accountService.registerOrganizer(validBody<z.output<typeof organizerRegisterSchema>>(c)), 201)
);
organizerAuthRoutes.post("/verify-email", zv(organizerVerifySchema), async (c) => {
  const { email, code } = validBody<z.output<typeof organizerVerifySchema>>(c);
  return respond(c)(await accountService.verifyOrganizerEmail(email, code));
});
organizerAuthRoutes.post("/resend-otp", zv(organizerResendSchema), async (c) => {
  const { email } = validBody<z.output<typeof organizerResendSchema>>(c);
  return respond(c)(await accountService.resendOrganizerOtp(email));
});

// /api/v1/backstage — login & Pengaturan akun (EO dan admin)
export const backstageAccountRoutes = new Hono<AppEnv>();

backstageAccountRoutes.post("/login", zv(backstageLoginSchema), async (c) => {
  const { role, email, password } = validBody<z.output<typeof backstageLoginSchema>>(c);
  return respond(c)(await accountService.login(role, email, password));
});
backstageAccountRoutes.get("/me", backstageAuth, async (c) => respond(c)(await accountService.me(c.get("actor"))));
backstageAccountRoutes.patch("/me", backstageAuth, zv(updateAccountSchema), async (c) =>
  respond(c)(await accountService.update(c.get("actor"), validBody<z.output<typeof updateAccountSchema>>(c)))
);
backstageAccountRoutes.post("/me/password", backstageAuth, zv(changePasswordSchema), async (c) => {
  const { current_password, new_password } = validBody<z.output<typeof changePasswordSchema>>(c);
  return respond(c)(await accountService.changePassword(c.get("actor"), current_password, new_password));
});
