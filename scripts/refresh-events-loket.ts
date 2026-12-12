// Ganti data event demo: hapus event yang belum punya foto (poster kosong atau URL poster mati) beserta seluruh
// datanya, lalu tambah event nyata dari LOKET (diambil manual, poster & logo EO sudah di Cloudinary wavy/events &
// wavy/organizers). Menulis ke database di DATABASE_URL (.env = Neon). TIDAK pernah dijalankan otomatis.
//
//   bun scripts/refresh-events-loket.ts                      -> dry-run: daftar event yang akan dihapus & ditambah
//   bun scripts/refresh-events-loket.ts --confirm=<nama-db>  -> tulis (nama harus sama dengan database di DATABASE_URL)
//
// Syarat: migration sampai 021 (poster_vertical) sudah jalan (scripts/migrate.ts).
// Yang ikut terhapus per event: order (+ tiket, pemegang, persetujuan, refund), kategori tiket, galeri, line up, kursi,
// staff event, pengingat, ulasan, lalu artis yang tidak dipakai event lain lagi. Akun EO & pelanggan tidak dihapus.
// Bisa dijalankan ulang: EO dicocokkan lewat email, event yang judulnya sudah ada di EO yang sama dilewati.
// Kata sandi EO baru dibuat acak dan hanya dicetak sekali di output (tidak disimpan di repo).
// Semua ditulis dalam satu transaksi; gagal = tidak ada yang ditulis.
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { sql } from "../src/db/client";
import type { EventType } from "../src/utils/event-types";
import { CDN, hasRealPoster, loketPoster } from "./loket-posters";

export const poster = (key: string) => `${CDN}/wavy/events/loket-${key}`;
/** banner landscape event; '' = tanpa banner (app memakai poster di atas latar blur) */
export const bannerOf = (e: Seed) => (e.banner === false ? "" : poster(e.key));
/** foto profil EO; '' = placeholder (EO di LOKET tanpa logo) */
export const logoOf = (o: Org) => (o.logo === false ? "" : `${CDN}/wavy/organizers/loket-${o.key}`);
const password = () => randomBytes(9).toString("base64url");

export type Ticket = { name: string; price: number; quota: number; benefits?: string };
export type Org = { key: string; name: string; slug: string; about: string; logo?: boolean };
export type Seed = {
  key: string;
  org: Org;
  title: string;
  artist: string;
  genre: string;
  type: EventType;
  /** topik (kolom category), dicocokkan ke kategori di frontend (lib/event-categories.ts) */
  category: string;
  /** "Nama tempat, Kota" — kota = bagian terakhir setelah koma (filter lokasi) */
  venue: string;
  date: string;
  /** false = event tanpa banner landscape (poster dari Instagram promotor) */
  banner?: boolean;
  about: string;
  highlights: string[];
  tickets: Ticket[];
};

const org = (key: string, name: string, slug: string, about: string, logo = true): Org => ({ key, name, slug, about, logo });

export const EVENTS: Seed[] = [
  {
    key: "sohyang",
    org: org("black-sky-universe", "PT Black Sky Universe", "black-sky-universe", "Promotor konser musik internasional."),
    title: "SOHYANG JAKARTA CONCERT",
    artist: "Sohyang",
    genre: "K-Pop / Vokal",
    type: "konser",
    category: "Musik",
    venue: "The Ballroom at Djakarta Theater, Jakarta Pusat",
    date: "2027-01-16T19:00:00+07:00",
    about: "Penyanyi bersuara kuat asal Korea Selatan, Sohyang, menggelar konser tunggal di Jakarta dengan lagu-lagu andalan dan aransemen baru.",
    highlights: ["Durasi sekitar 2 jam", "Semua kategori kursi bernomor", "Harga sudah termasuk pajak & biaya admin"],
    tickets: [
      { name: "VIP (Meet & Greet)", price: 2_700_000, quota: 234, benefits: "Kursi bernomor terdepan\nAkses meet & greet setelah acara" },
      { name: "Gold", price: 2_200_000, quota: 551, benefits: "Kursi bernomor" },
      { name: "Silver", price: 900_000, quota: 145, benefits: "Kursi bernomor" },
    ],
  },
  {
    key: "akmu",
    org: org("dream-factory", "Dream Factory Entertainment", "dream-factory-ent", "Promotor tur konser artis Korea di Indonesia."),
    title: "AKMU ASIA TOUR 2027 [AKDONGDEUL] IN JAKARTA",
    artist: "AKMU",
    genre: "K-Pop",
    type: "konser",
    category: "Musik",
    venue: "The Kasablanka Hall, Jakarta Selatan",
    date: "2027-01-23T19:00:00+07:00",
    about: "Duo kakak-adik AKMU kembali ke Indonesia lewat konser solo pertama mereka di Jakarta, bagian dari tur Asia 2027.",
    highlights: ["Konser solo perdana AKMU di Indonesia", "Setiap kategori mendapat poster tur spesial"],
    tickets: [
      { name: "Diamond", price: 2_900_000, quota: 700, benefits: "Area terdepan\nPoster tur spesial" },
      { name: "Platinum", price: 2_400_000, quota: 680, benefits: "Poster tur spesial" },
      { name: "Gold", price: 1_800_000, quota: 235, benefits: "Poster tur spesial" },
    ],
  },
  {
    key: "andoeska",
    org: org("henry-and-you", "Henry & You Channel", "henry-and-you", "Penyelenggara konser musik Minang."),
    title: "KONSER PENGHORMATAN KARYA B.ANDOESKA",
    artist: "Ernie Djohan",
    genre: "Pop Minang",
    type: "konser",
    category: "Musik",
    venue: "Hotel Imam Bonjol, Kota Padang",
    date: "2027-01-30T19:30:00+07:00",
    about: "Malam penghormatan untuk karya pencipta lagu Minang legendaris B. Andoeska, dibawakan Ernie Djohan bersama penyanyi Minang lintas generasi.",
    highlights: ["Lagu-lagu Minang klasik dengan aransemen baru", "Tamu penyanyi Minang lintas generasi"],
    tickets: [
      { name: "VVIP", price: 2_000_000, quota: 30, benefits: "Meja terdepan" },
      { name: "VIP", price: 1_000_000, quota: 30 },
      { name: "Reguler", price: 100_000, quota: 50 },
    ],
  },
  {
    key: "chars",
    org: org("rumah-seni", "Rumah Seni BEM KM FK Unand", "rumah-seni-fk-unand", "Komunitas seni mahasiswa FK Universitas Andalas."),
    title: "Charity Art of Rumah Seni (CHARS) 2027",
    artist: "Rumah Seni FK Unand",
    genre: "Teater musikal",
    type: "pertunjukan",
    category: "Seni & Budaya",
    venue: "Auditorium Universitas Andalas, Kota Padang",
    date: "2027-03-20T15:00:00+07:00",
    about: "Teater musikal amal yang mengangkat legenda Malin Kundang; sebagian hasil penjualan tiket disalurkan untuk kegiatan sosial.",
    highlights: ["Teater musikal kisah Malin Kundang", "Pertunjukan amal oleh mahasiswa FK Unand"],
    tickets: [
      { name: "LAKSANA", price: 35_000, quota: 100, benefits: "Kursi bagian depan" },
      { name: "BAHARI", price: 30_000, quota: 70, benefits: "Kursi bagian tengah" },
      { name: "OMBAK", price: 25_000, quota: 150, benefits: "Kursi bagian belakang" },
    ],
  },
  {
    key: "bigbang",
    org: org("pk-entertainment", "PK Entertainment", "pk-entertainment", "Promotor konser K-pop di Indonesia.", false),
    title: "BIGBANG 2026-2027 WORLD TOUR <XX : COSMOS> IN JAKARTA",
    artist: "BIGBANG",
    genre: "K-Pop",
    type: "konser",
    category: "Musik",
    venue: "Jakarta International Stadium, Jakarta Utara",
    date: "2027-01-16T19:00:00+07:00",
    banner: false,
    about: "Tur dunia ulang tahun ke-20 BIGBANG singgah di Jakarta International Stadium, dipromotori PK Entertainment, Sound Rhythm, dan AEG Presents.",
    highlights: ["Ulang tahun ke-20 BIGBANG", "Stadium show di JIS"],
    tickets: [
      { name: "Ultimate VIP (Standing)", price: 6_500_000, quota: 800 },
      { name: "Diamond VIP", price: 6_000_000, quota: 1_000 },
      { name: "Gold VIP", price: 5_500_000, quota: 1_200 },
      { name: "CAT 1", price: 4_750_000, quota: 3_000 },
      { name: "CAT 2", price: 3_750_000, quota: 4_000 },
      { name: "CAT 3", price: 2_850_000, quota: 5_000 },
      { name: "CAT 4", price: 2_550_000, quota: 5_000 },
      { name: "CAT 5", price: 2_250_000, quota: 6_000 },
      { name: "CAT 6", price: 1_850_000, quota: 5_000, benefits: "Pandangan terbatas" },
      { name: "CAT 7", price: 1_550_000, quota: 5_000, benefits: "Pandangan terbatas" },
    ],
  },
  {
    key: "westlife",
    org: org("sound-rhythm", "Sound Rhythm", "sound-rhythm", "Promotor konser internasional, bersama Folago Pro.", false),
    title: "WESTLIFE 25: THE ANNIVERSARY WORLD TOUR – Live in Jakarta",
    artist: "Westlife",
    genre: "Pop",
    type: "konser",
    category: "Musik",
    venue: "Stadion Utama Gelora Bung Karno, Jakarta Pusat",
    date: "2027-01-23T19:00:00+07:00",
    banner: false,
    about: "Tur 25 tahun Westlife, konser stadion pertama mereka di Stadion Utama Gelora Bung Karno.",
    highlights: ["25 Years of Hits", "Gelang LED untuk setiap penonton"],
    tickets: [
      { name: "VIP Package", price: 2_750_000, quota: 2_000, benefits: "Merchandise eksklusif, photocard, VIP laminate" },
      { name: "CAT 1", price: 2_500_000, quota: 4_000 },
      { name: "CAT 2", price: 2_250_000, quota: 6_000 },
      { name: "CAT 3", price: 1_850_000, quota: 8_000 },
      { name: "CAT 4", price: 1_450_000, quota: 8_000 },
      { name: "CAT 5", price: 1_250_000, quota: 10_000 },
      { name: "CAT 6", price: 850_000, quota: 10_000 },
    ],
  },
  {
    key: "exokase",
    org: org("ck-star", "CK Star Entertainment", "ck-star-entertainment", "Promotor konser & fancon K-pop di Indonesia.", false),
    title: "EXO-KASE Fancon Tour - SILENT CITY in JAKARTA",
    artist: "EXO-KASE",
    genre: "K-Pop",
    type: "konser",
    category: "Musik",
    venue: "Beach City International Stadium, Jakarta Utara",
    date: "2027-01-30T19:00:00+07:00",
    banner: false,
    about: "Fancon tur perdana EXO-KASE (Kai & Sehun) di Jakarta. Semua kategori duduk bernomor.",
    highlights: ["Fancon perdana Kai & Sehun", "Semua kursi bernomor"],
    tickets: [
      { name: "VIP", price: 3_200_000, quota: 600, benefits: "Lanyard, kartu laminasi, akses soundcheck" },
      { name: "CAT 1", price: 2_900_000, quota: 1_000 },
      { name: "CAT 2", price: 2_300_000, quota: 1_400 },
      { name: "CAT 3", price: 2_000_000, quota: 1_600 },
      { name: "CAT 4", price: 1_500_000, quota: 1_800 },
      { name: "CAT 5", price: 1_200_000, quota: 2_000 },
    ],
  },
  {
    key: "toto",
    org: org("color-asia-live", "Color Asia Live", "color-asia-live", "Promotor konser musik internasional.", false),
    title: "TOTO 50th Anniversary Tour 2027 - Live in Jakarta",
    artist: "TOTO",
    genre: "Rock",
    type: "konser",
    category: "Musik",
    venue: "Beach City International Stadium, Jakarta Utara",
    date: "2027-04-02T20:00:00+07:00",
    banner: false,
    about: "Konser 50 tahun band rock legendaris TOTO, membawakan hits seperti Africa, Rosanna, dan Hold the Line.",
    highlights: ["Tur 50 tahun TOTO", "Gratis masuk Ancol untuk setiap tiket"],
    tickets: [
      { name: "Festival", price: 950_000, quota: 1_500, benefits: "Berdiri" },
      { name: "Bronze", price: 1_250_000, quota: 1_200 },
      { name: "Silver", price: 1_450_000, quota: 1_000 },
      { name: "Gold", price: 2_100_000, quota: 800 },
      { name: "Platinum", price: 2_450_000, quota: 600 },
      { name: "Diamond VIP", price: 2_950_000, quota: 400 },
      { name: "Super VVIP", price: 4_500_000, quota: 150, benefits: "Termasuk snack & minuman" },
    ],
  },
  {
    key: "sekadar",
    org: org("chalychiya", "Chalychiya Chetyaningri", "chalychiya-chetyaningri", "Penyelenggara pertunjukan teater di Lampung.", false),
    title: "SEKADAR",
    artist: "Teater Sekadar",
    genre: "Teater",
    type: "pertunjukan",
    category: "Seni & Budaya",
    venue: "Taman Budaya Lampung, Kota Bandar Lampung",
    date: "2026-12-31T18:20:00+07:00",
    about: "Pertunjukan teater tentang Inggit Garnasih, istri Soekarno selama 20 tahun yang mendampinginya di masa perjuangan, diceritakan dari sudut pandang Inggit sendiri.",
    highlights: ["Dua pertunjukan: pagi & sore", "Kisah Inggit Garnasih di balik perjuangan Soekarno"],
    tickets: [
      { name: "SEKADAR PAGI", price: 10_000, quota: 150, benefits: "Pertunjukan pagi" },
      { name: "SEKADAR SORE", price: 35_000, quota: 150, benefits: "Pertunjukan sore" },
    ],
  },
  {
    key: "prosthetic",
    org: org("indah-rezeki", "Indah Rezeki", "indah-rezeki", "Penyelenggara kelas seni prostetik bersama Nusaarts Javawood Studios Academy.", false),
    title: "Private Class Prosthetic Arts (dan Factory Karya) bersama Nusaarts Javawood Studios Academy",
    artist: "Nusaarts Javawood Studios Academy",
    genre: "Seni prostetik",
    type: "workshop",
    category: "Seni & Budaya",
    venue: "Creative Hub Prawirotaman, Kota Yogyakarta",
    // kelas berjalan terus sejak Juni 2026; tanggal = akhir periode di LOKET
    date: "2027-06-30T15:45:00+07:00",
    about: "Kelas privat seni prostetik di Yogyakarta: SFX prosthetic makeup untuk film, teater & cosplay, hingga medical arts prosthetics, offline camp atau kelas online.",
    highlights: ["SFX prosthetic makeup film/teater/cosplay", "Medical arts prosthetics", "Booking gratis, jadwal menyesuaikan"],
    tickets: [{ name: "Free booking only", price: 0, quota: 50, benefits: "Booking jadwal kelas" }],
  },
  {
    key: "batukaras",
    org: org("wgtour", "WGtour travel", "wgtour-travel", "Agen open trip wisata Jawa Barat dari Bandung & Jabodetabek."),
    title: "EXPLORE BATUKARAS",
    artist: "WGtour travel",
    genre: "Open trip",
    type: "tur",
    category: "Travel",
    venue: "Pantai Batukaras, Kab. Pangandaran",
    // open trip berjalan sejak Oktober 2026; tanggal = akhir periode di LOKET
    date: "2026-12-31T20:25:00+07:00",
    about: "Open trip liburan ke Pantai Batukaras, Pangandaran, dengan titik kumpul di Bandung dan Jabodetabek.",
    highlights: ["Titik kumpul Bandung & Jabodetabek", "Bisa bayar DP 30% di LOKET"],
    tickets: [
      { name: "START BANDUNG", price: 945_000, quota: 30, benefits: "Berangkat dari Bandung" },
      { name: "START JAKARTA", price: 1_020_000, quota: 30, benefits: "Berangkat dari Jabodetabek" },
    ],
  },
  {
    key: "garut",
    org: org("wgtour", "WGtour travel", "wgtour-travel", "Agen open trip wisata Jawa Barat dari Bandung & Jabodetabek."),
    title: "LOST IN GARUT",
    artist: "WGtour travel",
    genre: "Open trip",
    type: "tur",
    category: "Travel",
    venue: "Kamojang, Kab. Garut",
    // open trip berjalan sejak Oktober 2026; tanggal = akhir periode di LOKET
    date: "2026-12-31T19:35:00+07:00",
    about: "Open trip liburan dekat ke Garut dengan titik kumpul di Bandung dan Jabodetabek.",
    highlights: ["Titik kumpul Bandung & Jabodetabek", "Bisa bayar DP 30% di LOKET"],
    tickets: [
      { name: "START BANDUNG", price: 675_000, quota: 30, benefits: "Berangkat dari Bandung" },
      { name: "START JAKARTA", price: 750_000, quota: 30, benefits: "Berangkat dari Jabodetabek" },
    ],
  },
  {
    key: "rawamangun",
    org: org("bagus-cantik", "PT Bagus & Cantik Indonesia", "bagus-cantik-indonesia", "Penyelenggara festival musik dan UMKM."),
    title: "RAWAMANGUN FESTIVAL 2026",
    artist: "Rawamangun Festival",
    genre: "Pop Indonesia",
    type: "festival",
    category: "Musik",
    venue: "Jakarta International Velodrome, Jakarta Timur",
    date: "2026-12-26T10:00:00+07:00",
    about: "Festival musik dan gaya hidup lintas generasi dua hari, menghadirkan musisi Indonesia sekaligus bazar UMKM.",
    highlights: ["Dua hari: Sabtu & Minggu", "Panggung musik + area UMKM"],
    tickets: [
      { name: "Daily Pass Sabtu", price: 220_000, quota: 2_700 },
      { name: "Daily Pass Minggu", price: 220_000, quota: 2_700 },
      { name: "Daily Pass Sabtu - Early Bird", price: 150_000, quota: 113 },
    ],
  },
  {
    key: "tropicalglow",
    org: org("summarecon-bandung", "Summarecon Mall Bandung", "summarecon-mall-bandung", "Pusat belanja dan hiburan di Bandung."),
    title: "NEW YEAR'S EVE CELEBRATION 2027 : TROPICAL GLOW",
    artist: "Tropical Glow",
    genre: "Pop",
    type: "konser",
    category: "Musik",
    venue: "Summarecon Mall Bandung, Kota Bandung",
    date: "2026-12-31T17:00:00+07:00",
    about: "Perayaan malam tahun baru bernuansa tropis dengan musik, pertunjukan, dan pesta kembang api di Summarecon Mall Bandung.",
    highlights: ["Pesta kembang api tengah malam", "Area festival berdiri & VIP duduk"],
    tickets: [
      { name: "Festival - Single", price: 100_000, quota: 670, benefits: "Area berdiri, pemandangan kembang api" },
      { name: "Festival - Couple", price: 180_000, quota: 670, benefits: "Untuk 2 orang, area berdiri" },
      { name: "VIP A - Single", price: 300_000, quota: 150, benefits: "Area duduk di belakang Platinum" },
    ],
  },
  {
    key: "beforeiftar",
    org: org("comika", "COMIKA EVENT", "comika-event", "Penyelenggara pertunjukan stand-up comedy."),
    title: "Before Iftar - 2027",
    artist: "Pandji Pragiwaksono",
    genre: "Stand-up comedy",
    type: "pertunjukan",
    category: "Komedi",
    venue: "Tennis Indoor Senayan, Jakarta Pusat",
    date: "2027-02-27T14:00:00+07:00",
    about: "Pertunjukan komedi menjelang berbuka puasa yang memadukan stand-up dengan pesan Ramadan, bersama Pandji Pragiwaksono dan Ustadz Felix Siauw.",
    highlights: ["Selesai menjelang waktu berbuka", "Kategori atas dapat akses soundcheck"],
    tickets: [
      { name: "Bronze", price: 150_000, quota: 99, benefits: "Stiker" },
      { name: "Silver", price: 200_000, quota: 100, benefits: "Stiker\nDiskon merchandise 5%" },
      { name: "Gold", price: 250_000, quota: 400, benefits: "Stiker\nDiskon merchandise 10%" },
      { name: "Platinum", price: 300_000, quota: 300, benefits: "Akses soundcheck\nDiskon merchandise 10%" },
    ],
  },
  {
    key: "wizardofoz",
    org: org("santa-laurensia", "Santa Laurensia Elementary School", "santa-laurensia", "Sekolah dengan produksi musikal tahunan."),
    title: "The Wizard of Oz – Youth Edition",
    artist: "Santa Laurensia Performing Arts",
    genre: "Musikal",
    type: "pertunjukan",
    category: "Keluarga",
    venue: "Basilea Convention Center, Kab. Tangerang",
    date: "2027-04-23T12:30:00+07:00",
    about: "Produksi musikal tahunan siswa Santa Laurensia: kisah Dorothy menuju Kota Zamrud, dengan tari, paduan suara, dan orkestra siswa.",
    highlights: ["Dua pertunjukan: 13.00 & 19.00", "Cocok untuk keluarga"],
    tickets: [
      { name: "Category 1", price: 750_000, quota: 90 },
      { name: "Category 2", price: 500_000, quota: 360 },
      { name: "Category 4", price: 250_000, quota: 79 },
    ],
  },
  {
    key: "fortune",
    org: org("fortune", "FORTUNE INDONESIA", "fortune-indonesia", "Media bisnis dan penyelenggara forum eksekutif."),
    title: "Fortune Indonesia Summit 2027",
    artist: "Fortune Indonesia Summit",
    genre: "Bisnis",
    type: "konferensi",
    category: "Bisnis",
    venue: "Royal Glasshouse Park Hyatt Jakarta, Jakarta Pusat",
    date: "2027-02-04T09:00:00+07:00",
    about: "Forum bisnis tahunan sehari penuh yang mempertemukan pimpinan perusahaan dan pembicara internasional untuk membahas arah ekonomi Indonesia.",
    highlights: ["Program sehari penuh", "Harga per orang lebih hemat untuk paket grup"],
    tickets: [
      { name: "Individual Pass", price: 650_000, quota: 300 },
      { name: "Duo Pass", price: 500_000, quota: 300, benefits: "Harga per orang, 2 tiket" },
      { name: "Group Pass", price: 400_000, quota: 150, benefits: "Harga per orang, 3 tiket" },
      { name: "Corporate Pass", price: 350_000, quota: 150, benefits: "Harga per orang, 5 tiket" },
    ],
  },
  {
    key: "blockx",
    org: org("innovation-factory", "Innovation Factory", "innovation-factory", "Penyelenggara konferensi teknologi."),
    title: "BlockX Conference",
    artist: "BlockX",
    genre: "Teknologi",
    type: "konferensi",
    category: "Bisnis",
    venue: "JS Luwansa, Jakarta Selatan",
    date: "2027-01-21T09:30:00+07:00",
    about: "Konferensi tentang pertemuan AI dan blockchain: pembiayaan institusi, aset digital, dan pengambilan keputusan berbasis AI.",
    highlights: ["Sesi panel & networking", "Sampai malam"],
    tickets: [
      { name: "Early Bird", price: 600_000, quota: 60 },
      { name: "Regular", price: 1_200_000, quota: 100 },
      { name: "VIP", price: 1_500_000, quota: 20 },
    ],
  },
  {
    key: "charityrun",
    org: org("charity-run", "Charity Run 2027", "charity-run-2027", "Panitia lari amal Pekanbaru."),
    title: "Charity Run Lions Club Pekanbaru x Anak WISDOM",
    artist: "Lions Club Pekanbaru",
    genre: "Lari",
    type: "sesi-olahraga",
    category: "Olahraga",
    venue: "SD Darma Yudha, Kota Pekanbaru",
    date: "2027-01-17T05:00:00+07:00",
    about: "Lari amal 5K dan 10K di Pekanbaru; hasil pendaftaran disalurkan untuk dana operasi katarak.",
    highlights: ["Start pukul 05.00", "Kategori 5K & 10K"],
    tickets: [
      { name: "5K Charity Run", price: 200_000, quota: 1_500 },
      { name: "10K Charity Run", price: 250_000, quota: 1_000 },
    ],
  },
  {
    key: "tkasmp",
    org: org("mantappu", "Mantappu Academy", "mantappu-academy", "Bimbingan belajar matematika online."),
    title: "Persiapan TKA SMP 2027 by Mantappu Academy",
    artist: "Mantappu Academy",
    genre: "Pendidikan",
    type: "workshop",
    category: "Pendidikan",
    venue: "Online via Zoom",
    date: "2027-01-18T19:00:00+07:00",
    about: "Kelas online persiapan Tes Kemampuan Akademik Matematika SMP: review konsep, latihan soal, dan kelas kilat sebelum ujian.",
    highlights: ["Kelas lewat Zoom, 19.00 WIB", "Pilih program sesuai kebutuhan"],
    tickets: [
      { name: "NgejarTKA SMP", price: 399_000, quota: 1_000, benefits: "Review materi dari dasar\nSenin, Rabu, Jumat" },
      { name: "AmbisTKA SMP", price: 399_000, quota: 1_000, benefits: "Latihan soal sesuai kisi-kisi" },
      { name: "NgebuTKA SMP", price: 249_000, quota: 1_000, benefits: "Kelas kilat seminggu" },
    ],
  },
  {
    key: "ruangpulang",
    org: org("ruang-pulang", "RUANG PULANG", "ruang-pulang", "Komunitas kajian dan sharing session."),
    title: "Sharing Session bersama Ust Koh Dennis Lim",
    artist: "Koh Dennis Lim",
    genre: "Kajian",
    type: "lainnya",
    category: "Agama",
    venue: "Susiana Tabrani Convention Hall, Kota Pekanbaru",
    date: "2027-01-24T09:00:00+07:00",
    about: "Sharing session bertema \"Sebelum Ramadhan, Pulanglah\": refleksi diri dan persiapan menyambut Ramadan.",
    highlights: ["Sesi pagi 09.00–11.30 WIB", "Area VIP & VVIP di barisan depan"],
    tickets: [
      { name: "Reguler", price: 178_000, quota: 400 },
      { name: "VIP", price: 299_000, quota: 240, benefits: "Kursi barisan depan" },
      { name: "VVIP", price: 499_000, quota: 80, benefits: "Kursi paling depan" },
    ],
  },
  {
    key: "dodola",
    org: org("gp-audio", "GP Audio & Solution", "gp-audio-solution", "Penyelenggara acara musik di Maluku Utara."),
    title: "Dodola Tropical Beach Party & Tour",
    artist: "Morotai Project",
    genre: "Beach party",
    type: "tur",
    category: "Travel",
    venue: "Pantai Dodola, Kab. Pulau Morotai",
    date: "2027-01-01T19:30:00+09:00",
    about: "Pesta pantai tahun baru sekaligus paket tur wisata Pulau Dodola, Morotai, untuk mengenalkan destinasi wisata Maluku Utara.",
    highlights: ["Paket tur dari Ternate, Tobelo, atau Morotai", "Kuota paket terbatas"],
    tickets: [
      { name: "Paket 1 - dari Ternate", price: 2_500_000, quota: 20 },
      { name: "Paket 2 - dari Tobelo", price: 1_500_000, quota: 30 },
      { name: "Paket 3 - dari Morotai", price: 1_000_000, quota: 50 },
    ],
  },
  {
    key: "smanostalgia",
    org: org("social-bread", "SOCIAL BREAD EVENT", "social-bread-event", "Penyelenggara acara komunitas dan bazar."),
    title: "BAZAAR NGABUBURIT BY SMA NOSTALGIA",
    artist: "SMA Nostalgia",
    genre: "Komunitas",
    type: "festival",
    category: "Kuliner",
    venue: "Petra Alpha School, Jakarta Barat",
    date: "2027-02-13T13:00:00+07:00",
    about: "Balik ke masa SMA selama dua hari: kegiatan ala sekolah di siang hari, lanjut bazar kuliner ngabuburit menjelang berbuka.",
    highlights: ["13.00–17.00 kegiatan SMA Nostalgia", "17.00–20.00 bazar ngabuburit"],
    tickets: [
      { name: "Full Experience 13 Feb", price: 350_000, quota: 45 },
      { name: "Full Experience 14 Feb", price: 350_000, quota: 45 },
      { name: "Bazaar Ngabuburit Saja 13 Feb", price: 25_000, quota: 800, benefits: "Hanya bazar, 15.00–20.00" },
    ],
  },
];

export const TERMS = [
  { title: "Tiket", items: ["Satu QR berlaku untuk satu orang.", "Tiket tidak dapat dikembalikan kecuali acara dibatalkan."] },
  { title: "Di lokasi", items: ["Tunjukkan QR dan identitas di pintu masuk.", "Ikuti arahan panitia dan petugas keamanan."] },
];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const descriptionOf = (e: Seed) =>
  `<p>${esc(e.about)}</p><ul>${e.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` +
  `<p>Info acara mengikuti halaman resmi penyelenggara di LOKET.</p>`;

type Target = { id: number; title: string; poster_url: string; orders: number; reason: string };

/** poster kosong, atau URL poster yang jawabannya 404/410 (gagal jaringan dianggap masih ada, tidak dihapus) */
async function missingPoster(url: string): Promise<string | null> {
  if (!url.trim()) return "poster kosong";
  if (!/^https?:\/\//.test(url)) return "poster bukan URL";
  try {
    const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
    return res.status === 404 || res.status === 410 ? `poster ${res.status}` : null;
  } catch {
    return null;
  }
}

const url = new URL(process.env.DATABASE_URL!);
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
const confirmArg = process.argv.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);

async function main() {
  console.log(`Target : ${url.hostname} / database "${dbName}"`);
  const [mig] = await sql<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '021') AS ok`;
  if (!mig.ok) throw new Error("skema belum terbaru (butuh migration 021 poster_vertical); jalankan scripts/migrate.ts dulu");

  const events = await sql<{ id: number; title: string; poster_url: string; orders: number }[]>`
    SELECT e.id, e.title, e.poster_url, (SELECT COUNT(*) FROM orders o WHERE o.event_id = e.id)::int AS orders
    FROM events e ORDER BY e.id
  `;
  const targets: Target[] = [];
  for (const e of events) {
    const reason = await missingPoster(e.poster_url);
    if (reason) targets.push({ ...e, reason });
  }
  console.log(`\nDihapus: ${targets.length} dari ${events.length} event (tanpa foto)`);
  for (const t of targets) console.log(`  - #${t.id} ${t.title} — ${t.reason}, ${t.orders} order`);

  const orgEmails = [...new Set(EVENTS.map((e) => `${e.org.slug}@loket-demo.wavy.invalid`))];
  const existingOrgs = await sql<{ id: number; email: string }[]>`SELECT id, email FROM organizers WHERE email IN ${sql(orgEmails)}`;
  console.log(`\nDitambah: ${EVENTS.length} event LOKET, ${orgEmails.length - existingOrgs.length} EO baru (${existingOrgs.length} EO sudah ada)`);
  for (const e of EVENTS) console.log(`  - [${e.type}/${e.category}] ${e.title} — ${e.org.name}, ${e.venue}, ${e.tickets.length} kategori tiket`);

  if (confirmArg === undefined) {
    console.log(`\nDry-run, tidak ada yang ditulis. Jalankan ulang dengan --confirm=${dbName}.`);
    return;
  }
  if (confirmArg !== dbName) {
    console.error(`\n--confirm="${confirmArg}" tidak sama dengan nama database "${dbName}". Dibatalkan.`);
    process.exitCode = 2;
    return;
  }

  const credentials: { email: string; password: string }[] = [];
  let added = 0;
  let skipped = 0;

  await sql.begin(async (tx) => {
    // 1. hapus event tanpa foto: order dulu (FK RESTRICT; tiket/pemegang/refund ikut CASCADE), lalu event
    //    (kategori tiket, galeri, line up, kursi, staff event, pengingat, ulasan ikut CASCADE)
    const ids = targets.map((t) => t.id);
    if (ids.length) {
      const artistIds = (
        await tx<{ id: number }[]>`
          SELECT artist_id AS id FROM events WHERE id IN ${tx(ids)}
          UNION SELECT artist_id FROM event_lineup WHERE event_id IN ${tx(ids)}
        `
      ).map((r) => r.id);
      await tx`DELETE FROM orders WHERE event_id IN ${tx(ids)}`;
      await tx`DELETE FROM events WHERE id IN ${tx(ids)}`;
      if (artistIds.length)
        await tx`
          DELETE FROM artists a WHERE a.id IN ${tx(artistIds)}
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.artist_id = a.id)
            AND NOT EXISTS (SELECT 1 FROM event_lineup l WHERE l.artist_id = a.id)
        `;
    }

    // 2. EO dari LOKET (aktif, sudah terverifikasi), logo = foto profil
    const orgId = new Map<string, number>();
    for (const e of EVENTS) {
      if (orgId.has(e.org.key)) continue;
      const email = `${e.org.slug}@loket-demo.wavy.invalid`;
      const [found] = await tx<{ id: number }[]>`SELECT id FROM organizers WHERE email = ${email}`;
      if (found) {
        await tx`UPDATE organizers SET avatar_url = ${logoOf(e.org)}, updated_at = now() WHERE id = ${found.id}`;
        orgId.set(e.org.key, found.id);
        continue;
      }
      const pw = password();
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO organizers (name, email, password, status, email_verified_at, reviewed_at, slug, avatar_url, about)
        VALUES (${e.org.name}, ${email}, ${bcrypt.hashSync(pw, 10)}, 'active', now(), now(), ${e.org.slug},
                ${logoOf(e.org)}, ${e.org.about})
        RETURNING id
      `;
      orgId.set(e.org.key, row.id);
      credentials.push({ email, password: pw });
    }

    // 3. artis (headliner) + event + kategori tiket
    for (const e of EVENTS) {
      const oid = orgId.get(e.org.key)!;
      const [dup] = await tx`SELECT 1 FROM events WHERE organizer_id = ${oid} AND title = ${e.title}`;
      if (dup) {
        skipped++;
        continue;
      }
      const [known] = await tx<{ id: number }[]>`SELECT id FROM artists WHERE organizer_id = ${oid} AND name = ${e.artist} LIMIT 1`;
      const artist =
        known ??
        (await tx<{ id: number }[]>`INSERT INTO artists (organizer_id, name, genre) VALUES (${oid}, ${e.artist}, ${e.genre}) RETURNING id`)[0];
      const [ev] = await tx<{ id: number }[]>`
        INSERT INTO events (organizer_id, artist_id, title, category, event_type, venue, date, poster_url, poster_vertical,
                            banner_url, description, terms, status)
        VALUES (${oid}, ${artist.id}, ${e.title}, ${e.category}, ${e.type}, ${e.venue}, ${new Date(e.date)},
                ${loketPoster(e.key)}, ${hasRealPoster(e.key)}, ${bannerOf(e)}, ${descriptionOf(e)}, ${tx.json(TERMS)},
                'published')
        RETURNING id
      `;
      for (const t of e.tickets)
        await tx`
          INSERT INTO ticket_categories (event_id, name, price, quota, benefits)
          VALUES (${ev.id}, ${t.name}, ${t.price}, ${t.quota}, ${t.benefits ?? ""})
        `;
      added++;
    }
  });

  console.log(`\nSelesai: ${targets.length} event tanpa foto dihapus, ${added} event LOKET ditambah, ${skipped} sudah ada (dilewati).`);
  if (credentials.length) {
    console.log("Akun EO baru (simpan sendiri, tidak dicetak ulang):");
    for (const c of credentials) console.log(`  ${c.email.padEnd(48)} ${c.password}`);
  }
}

// update-loket-posters.ts memakai EVENTS dkk dari file ini, jadi main hanya jalan bila file ini yang dieksekusi
if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    console.error("refresh-events-loket gagal (tidak ada yang ditulis):", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
