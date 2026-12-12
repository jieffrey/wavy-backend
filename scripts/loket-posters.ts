// Poster event (LOKET & Instagram promotor) di Cloudinary, dipakai refresh-events-loket.ts & update-loket-posters.ts.
// LOKET hampir selalu hanya punya banner landscape. Poster vertikal asli (Instagram promotor atau galeri event
// di LOKET) dipakai bila ada; event lain memakai banner aslinya utuh di tengah kanvas 4:5 dengan latar banner yang sama diblur
// (transformasi Cloudinary, tanpa AI). Event berposter asli ditandai events.poster_vertical = true; carousel home
// memakai konser berposter asli (homepage.service.ts).

export const CDN = "https://res.cloudinary.com/pbzbhdg3/image/upload";

/** Banner landscape utuh di tengah kanvas 4:5, latar atas-bawah = banner yang sama diblur & digelapkan. */
export const verticalFromBanner = (key: string) =>
  `${CDN}/c_fill,w_800,h_1000/e_blur:1800/e_brightness:-25/l_wavy:events:loket-${key},w_800,c_scale/fl_layer_apply,g_center/f_auto,q_auto/wavy/events/loket-${key}`;

// Poster vertikal asli (Cloudinary wavy/events/<id>): dari Instagram promotor/LOKET (ig-*) atau galeri event di LOKET
// (loket-*-poster). Gambar vertikal AKMU & Wizard of Oz di galeri LOKET ternyata denah tempat duduk, dan galeri
// SEKADAR berisi poster contoh acara lain, jadi tidak dipakai.
const REAL: Record<string, string> = {
  sohyang: "ig-sohyang-poster", // @loketcom
  akmu: "ig-akmu-poster", // @dfemalaysia
  bigbang: "ig-bigbang-poster", // @pkentertainment.id
  westlife: "ig-westlife-poster-v2", // @soundrhythm
  exokase: "ig-exo-poster", // @loketcom
  toto: "ig-toto-poster", // @colorasialive
  chars: "loket-chars-poster",
  prosthetic: "loket-prosthetic-poster",
  batukaras: "loket-batukaras-poster",
  garut: "loket-garut-poster",
};

export const hasRealPoster = (key: string) => key in REAL;

export const loketPoster = (key: string) =>
  hasRealPoster(key) ? `${CDN}/f_auto,q_auto/wavy/events/${REAL[key]}` : verticalFromBanner(key);
