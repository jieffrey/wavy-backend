// Poster event LOKET di Cloudinary, dipakai refresh-events-loket.ts & update-loket-posters.ts.
// LOKET hampir selalu hanya punya banner landscape. Poster vertikal asli (dari galeri event di LOKET) dipakai bila
// ada; event lain memakai banner aslinya utuh di tengah kanvas 4:5 dengan latar banner yang sama diblur
// (transformasi Cloudinary, tanpa AI). Event berposter asli ditandai events.poster_vertical = true, dan hanya event
// itu yang tampil di carousel home bila ada (homepage.service.ts).

export const CDN = "https://res.cloudinary.com/pbzbhdg3/image/upload";

/** Banner landscape utuh di tengah kanvas 4:5, latar atas-bawah = banner yang sama diblur & digelapkan. */
export const verticalFromBanner = (key: string) =>
  `${CDN}/c_fill,w_800,h_1000/e_blur:1800/e_brightness:-25/l_wavy:events:loket-${key},w_800,c_scale/fl_layer_apply,g_center/f_auto,q_auto/wavy/events/loket-${key}`;

// Poster vertikal asli dari galeri event di LOKET (diunggah ke Cloudinary wavy/events/loket-<key>-poster).
// Gambar vertikal AKMU & Wizard of Oz di LOKET ternyata denah tempat duduk, dan galeri SEKADAR berisi poster contoh
// acara lain (tanggal "32 Desember 2014"), jadi tidak dipakai.
const REAL_KEYS = new Set(["chars", "prosthetic", "batukaras", "garut"]);

export const hasRealPoster = (key: string) => REAL_KEYS.has(key);

export const loketPoster = (key: string) =>
  hasRealPoster(key) ? `${CDN}/f_auto,q_auto/wavy/events/loket-${key}-poster` : verticalFromBanner(key);
