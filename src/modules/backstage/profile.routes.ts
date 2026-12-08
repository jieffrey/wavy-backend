import { Hono } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { zv } from "../../utils/validate";
import { profileImagesSchema, profileSchema, slugSchema } from "./profile.schema";
import { profileService } from "./profile.service";

// Dipasang di router backstage (sudah lewat backstageAuth). Hanya EO; admin -> 403.
//   GET   /api/v1/backstage/profile          profil publik EO (pengaturan akun) + event untuk Featured Event
//   PUT   /api/v1/backstage/profile          simpan informasi akun
//   PATCH /api/v1/backstage/profile/images   simpan foto profil / banner (URL Cloudinary)
//   PUT   /api/v1/backstage/profile/slug     ganti tautan singkat (sekali)
//   GET   /api/v1/backstage/tier             Tier Saya
const profileRoutes = new Hono<AppEnv>();

profileRoutes.get("/profile", async (c) => respond(c)(await profileService.get(c.get("actor"))));
profileRoutes.put("/profile", zv(profileSchema), async (c) =>
  respond(c)(await profileService.update(c.get("actor"), validBody<z.output<typeof profileSchema>>(c)))
);
profileRoutes.patch("/profile/images", zv(profileImagesSchema), async (c) =>
  respond(c)(await profileService.updateImages(c.get("actor"), validBody<z.output<typeof profileImagesSchema>>(c)))
);
profileRoutes.put("/profile/slug", zv(slugSchema), async (c) =>
  respond(c)(await profileService.setSlug(c.get("actor"), validBody<z.output<typeof slugSchema>>(c).slug))
);
profileRoutes.get("/tier", async (c) => respond(c)(await profileService.tier(c.get("actor"))));

export default profileRoutes;
