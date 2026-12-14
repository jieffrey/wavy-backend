// Denah kursi event disimpan di events.seatmap sebagai JSON { name, images[] } (string kosong = tidak ada).
// Format lama { name, image } tetap dibaca.
export type Seatmap = { name: string; images: string[] };

export function parseSeatmap(raw: unknown): Seatmap | null {
  if (!raw) return null;
  try {
    const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as { name?: string; image?: string; images?: string[] } | null;
    if (!parsed) return null;
    const images = parsed.images?.length ? parsed.images : parsed.image ? [parsed.image] : [];
    if (!images.length) return null;
    return { name: parsed.name ?? "", images };
  } catch {
    return null;
  }
}

/** Nilai kolom events.seatmap dari input; tanpa gambar = string kosong (tidak ada denah). */
export function seatmapColumn(input: Seatmap): string {
  const images = input.images.filter((u) => u.trim() !== "");
  return images.length ? JSON.stringify({ name: input.name.trim(), images }) : "";
}
