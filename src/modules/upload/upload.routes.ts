import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../middleware/auth.middleware";
import { respond, validBody } from "../../types/result";
import { zv } from "../../utils/validate";
import { uploadService } from "./upload.service";

// Dipasang di router backstage (sudah lewat backstageAuth): POST /api/v1/backstage/uploads/sign
const signSchema = z.object({ kind: z.enum(["banner", "poster", "gallery", "artist", "organizer"]) });

const uploadRoutes = new Hono<AppEnv>();
uploadRoutes.post("/uploads/sign", zv(signSchema), (c) =>
  respond(c)(uploadService.sign(validBody<z.output<typeof signSchema>>(c).kind))
);

export default uploadRoutes;
