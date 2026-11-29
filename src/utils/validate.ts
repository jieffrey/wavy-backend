import type { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import type { AppEnv } from "../middleware/auth.middleware";
import { errorBody } from "../types/result";

// 400 { error: { code: "VALIDATION_ERROR", message, field } } — bentuk sama dengan error aturan bisnis lain,
// bukan ZodError mentah. `field` = path field pertama yang salah (untuk pesan per field di klien).
export const zv = <T extends z.ZodTypeAny>(schema: T) =>
  zValidator<T, "json", AppEnv, string>("json", schema, (result, c) => {
    if (result.success) return;
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    return c.json(
      errorBody(field ? `${field}: ${first.message}` : "invalid request body", "VALIDATION_ERROR", field ? { field } : undefined),
      400
    );
  });
