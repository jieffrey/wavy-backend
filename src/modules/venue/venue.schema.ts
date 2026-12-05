import { z } from "zod";

// PUT /backstage/events/:id/venue: template (null = tanpa venue) + seluruh mapping section -> kategori.
// Section yang tidak dikirim = belum dipetakan. Validasi template/key/kategori ada di venue.service.
export const venueMappingSchema = z.object({
  template_key: z.string().regex(/^[a-z0-9-]{1,40}$/, "template_key is invalid").nullable(),
  sections: z
    .array(
      z.object({
        key: z.string().regex(/^[A-Za-z0-9-]{1,20}$/, "section key is invalid"),
        category_id: z.number().int().positive(),
      })
    )
    .max(200),
});

export type VenueMappingInput = z.output<typeof venueMappingSchema>;
