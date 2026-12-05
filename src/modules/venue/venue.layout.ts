import { z } from "zod";

// Layout venue = DATA (kolom venue_templates.layout), bukan kode komponen. Satuan meter, sudut derajat.
// Bentuk yang sama dibaca wavy-next (src/lib/venue/layout.ts) untuk menggambar stadion 3D & peta 2D;
// ubah keduanya bersamaan.
//
// Koordinat: tampak atas, x ke kanan, z ke bawah layar. Sudut 0° = +x, 90° = +z.
// Tribun = cincin oval di luar elips (rx, rz). Tingkat ke-n dimulai `gap` meter di luar tingkat sebelumnya,
// tebal `depth` meter, dibagi `sections` potongan sama besar, kecuali busur `skip_arc` di belakang panggung.
// Key section tribun = prefix + nomor (A1..An); key blok floor eksplisit.

const key = z.string().regex(/^[A-Za-z0-9-]{1,20}$/, "section key: 1-20 huruf/angka/strip");

export const tierSchema = z.object({
  key: z.string().min(1).max(20),
  label: z.string().min(1).max(40),
  prefix: z.string().regex(/^[A-Z]{1,2}$/, "prefix: 1-2 huruf besar"),
  sections: z.number().int().min(4).max(40),
  rows: z.number().int().min(2).max(40),
  gap: z.number().min(0).max(30), // jarak dari tepi elips (tingkat 1) / dari tingkat sebelumnya
  depth: z.number().min(4).max(40), // tebal cincin (radial)
  base: z.number().min(0).max(60), // tinggi baris pertama
  rise: z.number().min(0.1).max(1.5), // naik per meter radial
  // busur tanpa kursi di sisi panggung; harus cukup lebar supaya tengah section tidak berada di belakang bidang layar
  // (kalau tidak, tampilan "lihat dari section" hanya menghadap punggung rangka LED)
  skip_arc: z.number().min(0).max(180),
});

export const floorBlockSchema = z.object({
  key,
  label: z.string().min(1).max(40),
  x: z.number(),
  z: z.number(),
  w: z.number().min(2).max(80),
  d: z.number().min(2).max(80),
});

export const venueLayoutSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(["stadium", "arena"]),
    rx: z.number().min(10).max(150),
    rz: z.number().min(10).max(150),
    stage: z.object({
      angle: z.number().min(0).max(360),
      width: z.number().min(4).max(80),
      depth: z.number().min(2).max(40),
      screen: z.object({ width: z.number().min(2).max(80), height: z.number().min(1).max(40) }),
    }),
    tiers: z.array(tierSchema).min(1).max(3),
    floor: z.array(floorBlockSchema).max(12),
  })
  .superRefine((l, ctx) => {
    const keys = sectionKeys(l);
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate section key ${dup}` });
  });

export type VenueLayout = z.infer<typeof venueLayoutSchema>;

/** Semua key section yang bisa dipetakan: tribun per tingkat lalu blok floor. */
export function sectionKeys(layout: Pick<VenueLayout, "tiers" | "floor">): string[] {
  return [
    ...layout.tiers.flatMap((t) => Array.from({ length: t.sections }, (_, i) => `${t.prefix}${i + 1}`)),
    ...layout.floor.map((b) => b.key),
  ];
}
