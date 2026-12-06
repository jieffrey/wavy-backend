# Panduan Testing API — Wavy Backend

Dokumen ini untuk testing manual seluruh endpoint. Base URL: `http://localhost:1420/api/v1`.

## Setup

```bash
bun install
# isi .env (PORT, DATABASE_URL, JWT_SECRET, SMTP_*, MIDTRANS_*, TICKET_SIGNING_*, CLOUDINARY_*, WEB_URL)
bun scripts/gen-ticket-key.ts           # sekali: kunci Ed25519 QR tiket -> salin ke .env
bun scripts/migrate.ts                  # terapkan db/migrations/*.sql yang belum jalan (idempotent)
bun scripts/migrate.ts --status         # lihat migration yang tertunda
bun scripts/create-admin.ts --email ... --name ... --password ...   # admin pertama (lihat di bawah)
bun run dev                 # atau: bun src/index.ts
bun run typecheck           # cek tipe
```

### Skema database

- Satu sumber skema: `db/migrations/NNN_nama.sql` (FK, CHECK, NOT NULL). Diagram & penjelasan: `wavy-next/docs/DATABASE.md`.
- Setiap file yang dijalankan dicatat di tabel `schema_migrations`. File yang sudah di-merge **tidak diedit**; perubahan = file baru.
- `bun scripts/db-reset.ts` = reset total (kosongkan semua data kecuali admin). Tanpa argumen hanya dry-run;
  jalan sungguhan butuh `--confirm=<nama-database>`. Langkah lengkap untuk Neon ada di laporan v2 / `wavy-next/docs/PLAN-v2.md` §5.
- `bun scripts/seed-demo-v3.ts` = data demo **fiktif** 4 role (PLAN-v3 §8): admin demo, EO Wavy Official +
  "Gelombang Kreatif" (aktif) + "Nada Senja Organizer" (pending), 2 staff per EO aktif (ditugaskan), 8 event
  (tayang dengan kategori berakhir/terbuka/nonaktif/belum dibuka, sold out, closed, berakhir, hari ini dengan tiket
  sudah discan + 1 scan ganda, draft), 3 pelanggan `demo.pembeli*@example.com` dengan order paid/pending/expired/cancelled.
  Butuh `TICKET_SIGNING_KEY` yang sama dengan backend. Kata sandi akun demo dibuat acak dan **hanya dicetak di output**.
  Tanpa argumen dry-run; tulis butuh `--confirm=<nama-database>`. Tidak pernah otomatis; menolak jalan bila data demo sudah ada.
- Setelah `db-reset`, tabel `organizers` berisi satu baris bawaan **Wavy Official** (dibuat migration 002, tidak bisa login).

### Membuat / mengganti akun admin

Akun admin tidak bisa daftar sendiri. Buat lewat script (menulis ke database di `DATABASE_URL`, yaitu Neon kalau pakai `.env`):

```bash
bun scripts/create-admin.ts --email admin@contoh.id --name "Nama Admin" --password "password-minimal-8"
```

- Email belum ada → admin baru dibuat. Email sudah ada → nama & password diganti (tidak ada baris dobel).
- Password di-hash dengan bcryptjs cost 10, sama dengan yang dicek `POST /admin/login`.
- Password tidak pernah dicetak ke log. Karena dikirim lewat argumen, hapus dari riwayat shell setelahnya
  (mis. jalankan dengan spasi di depan perintah bila `HISTCONTROL=ignorespace`).
- Email disimpan apa adanya (hanya di-trim) dan login mencocokkan email persis, jadi pakai huruf yang sama saat login.
- Coba ke database lokal dulu: `DATABASE_URL=postgres://postgres:postgres@localhost:5432/wavy_test DATABASE_SSL=disable bun scripts/create-admin.ts ...`

## Test otomatis (`bun test`)

Semua test butuh **Postgres lokal** terpisah dan tidak pernah memakai `DATABASE_URL` dari `.env`.

```bash
createdb wavy_test   # sekali saja; nama wajib berakhiran _test
TEST_DATABASE_URL=postgres://postgres:<password>@localhost:5432/wavy_test bun test
```

- Setiap run, skema `public` di database test di-DROP lalu dibangun ulang dari `db/migrations/*.sql` (sama dengan produksi).
- Preload menolak jalan kalau `TEST_DATABASE_URL` kosong, host-nya bukan lokal, atau nama database tidak berakhiran `_test`.
- SSL otomatis dimatikan untuk test (`DATABASE_SSL=disable`).

Kredensial default test yang dipakai di dokumen ini:

| Role | Email | Password |
|------|-------|----------|
| Admin | dibuat dengan `scripts/create-admin.ts` | sesuai `--password` |
| Customer | `customer@test.com` (login via OTP) | — |

## Header Auth

Semua route yang butuh login memakai `Authorization: Bearer <token>`:

| Role | Claim di JWT | Header token dari |
|------|--------------|-------------------|
| Admin | `typ: backstage, role: admin, sub` | `POST /backstage/login {role:"admin"}` (alias `POST /admin/login`) |
| EO | `typ: backstage, role: organizer, sub` | `POST /backstage/login {role:"organizer"}` (EO aktif saja) |
| Staff | `typ: staff, sub, scope: full\|sync` | `POST /staff/login` (12 jam; staff nonaktif dapat `scope: sync` 1 jam) |
| Customer | `customer_id` | `POST /auth/verify-otp` |

Token admin lama `{ admin_id }` masih diterima. Status EO & staff dibaca dari DB di setiap request
(suspend / nonaktif langsung berlaku). Daftar endpoint v3 lengkap: `wavy-next/docs/PLAN-v3.md` §3.

### Ringkas endpoint v3

| Grup | Endpoint |
|---|---|
| Daftar EO | `POST /auth/organizer/register` → `POST /auth/organizer/verify-email` (OTP) → tunggu admin; `POST /auth/organizer/resend-otp` |
| Akun backstage | `GET/PATCH /backstage/me`, `POST /backstage/me/password` |
| Backstage (EO = miliknya, admin = semua, `?organizer_id=`) | `/backstage/events[?tab=upcoming\|ended\|draft&q=]`, `/backstage/events/:id/{publish,close-sales,reopen-sales,images,images/order,terms,lineup,tickets,stats/visitors,stats/checkin,staff,scan-conflicts,ticket-categories}`, `/backstage/ticket-categories/:id[/active]`, `/backstage/event-images/:id`, `/backstage/artists`, `/backstage/orders[/export?format=csv\|xlsx]`, `/backstage/staff`, `/backstage/scan/validate {qr_code\|code, event_id}`, `/backstage/uploads/sign`, `/backstage/dashboard` |
| Admin saja | `/admin/organizers[?status=]`, `/admin/organizers/:id/{approve,reject,suspend,unsuspend}`, `/admin/users?type=organizer\|customer\|staff`, `/admin/platform/stats` |
| Staff (mobile) | `/staff/me`, `/staff/events`, `/staff/events/:id/manifest`, `/staff/events/:id/stats`, `POST /staff/sync` |
| Publik | `GET /tickets/public-key` |

Bagian di bawah ini masih memakai path `/admin/...` lama untuk kelola event; path itu tetap berlaku untuk admin dan
sama dengan `/backstage/...`.

Contoh: `curl -H "Authorization: Bearer eyJ..." ...`

---

## 1. Health & Auth

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 1.1 | GET | `/health` | — | Cek server hidup, respon `{ "status": "ok" }` |
| 1.3 | POST | `/auth/send-otp` | — | Kirim OTP ke email customer (email baru = akun dibuat tanpa nama). Satu alur untuk masuk & daftar |
| 1.4 | POST | `/auth/verify-otp` | — | Verifikasi OTP → token customer |

**1.3** Kirim OTP — `{ "email": "customer@test.com" }`
→ `200` `{ "message": "OTP sent to email" }`
→ `429` setelah 3× dalam 5 menit (cek DB `otp_codes`).

**1.4** Verifikasi OTP — `{ "email": "customer@test.com", "code": "123456" }`
→ `200` `{ "access_token": "...", "customer": { id, name, email }, "needs_name": true|false }` — `needs_name: true` = akun baru/nama kosong; klien minta nama lalu `PATCH /me`.
- Email di-trim + huruf kecil (satu orang = satu akun).
→ `401` kode salah/kedaluwarsa; `429` setelah 5× percobaan gagal.

> Catatan: OTP dikirim lewat email sungguhan (SMTP Gmail). Ambil kode dari inbox test.

---

## 2. Publik: Homepage & Concert

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 2.1 | GET | `/homepage` | — | Homepage: featured events, popular artists |
| 2.2 | GET | `/concerts` | — | List konser published + closed (draft tersembunyi); filter `?category=` & `?q=` |
| 2.3 | GET | `/concerts/:id` | — | Detail konser + kategori + rating/review + countdown |

**2.1** → `200` `{ featured_events[], popular_artists[] }`
- `featured_events`: konser `published` dengan `date >= now()`, urut tanggal, max 6, tiap item ada `remaining_ticket` (rumus sama dengan `/concerts`: dikurangi order pending aktif) dan `sales_status`.
- `popular_artists`: urut `follower_count` DESC.

**2.2** — `GET /concerts?category=Rock&q=Dewa` → `200` array.
- Filter `category` cocok dgn kolom `events.category`.
- `q` mencocokkan `title` atau nama artist (case-insensitive).

**2.3** → `200` `{ ...event, ticket_categories[], reviews[], avg_rating, review_count, countdown_seconds }`
- `countdown_seconds` = detik tersisa ke tanggal konser (0 jika sudah lewat).
- `sales_status`: `upcoming` | `open` | `closed` | `sold_out` (sumber: `src/utils/sales-status.ts`), plus `sales_start_at` / `sales_end_at` (null = tanpa batas). Tiap `ticket_categories[]` punya `sales_status` sendiri: `sold_out` jika `remaining` 0, selain itu ikut event. Daftar `/concerts` juga mengirim `sales_status` + tenggat.
- `avg_rating`/`review_count` dari tabel `reviews`.
- `404` jika konser tidak ada atau masih `draft`. Event `closed` tetap `200` dengan `sales_status: "closed"`.

---

## 3. Kelola event (Auth: `admin_id`)

Base: `/api/v1/admin` — dulu Creator Studio EO (`/organizer/*`); role EO sudah dihapus, event & artis milik platform.

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 3.1 | GET | `/events` | ✓ | List semua event + statistik kuota |
| 3.2 | POST | `/events` | ✓ | Buat event (draft) |
| 3.3 | GET | `/events/:id` | ✓ | Detail event + kategori |
| 3.4 | PUT | `/events/:id` | ✓ | Update event |
| 3.5 | DELETE | `/events/:id` | ✓ | Hapus event |
| 3.6 | POST | `/events/:id/publish` | ✓ | Publish → buka penjualan + notif follower |
| 3.7 | POST | `/events/:id/close-sales` | ✓ | Tutup penjualan (status `closed`) |
| 3.7a | POST | `/events/:id/reopen-sales` | ✓ | Buka lagi: `closed` → `published` (status penjualan tetap dihitung dari tenggat & kuota) |
| 3.8 | GET | `/events/:id/ticket-categories` | ✓ | List kategori tiket |
| 3.9 | POST | `/events/:id/ticket-categories` | ✓ | Buat kategori tiket |
| 3.10 | PUT | `/ticket-categories/:id` | ✓ | Update kategori (quota ≥ sold + pending aktif) |
| 3.11 | DELETE | `/ticket-categories/:id` | ✓ | Hapus kategori |
| 3.12 | GET | `/artists` | ✓ | List artist |
| 3.13 | POST | `/artists` | ✓ | Buat artist |
| 3.14 | PUT | `/artists/:id` | ✓ | Update artist |
| 3.15 | DELETE | `/artists/:id` | ✓ | Hapus artist (`409 ARTIST_HAS_EVENTS` bila dipakai event) |
| 3.16 | GET | `/dashboard` | ✓ | Tiket terjual, kuota per kategori, revenue, check-in; `?event_id=` untuk satu event |
| 3.17 | GET | `/orders` | ✓ | List order; filter `?status=` & `?event_id=` |
| 3.22 | GET | `/dashboard/sales` | ✓ | Penjualan harian (`?days=`, `?event_id=`) |
| 3.23 | GET | `/orders/:id` | ✓ | Detail order + tiket |
| 3.18 | POST | `/orders/:id/verify` | ✓ | Approve/reject pembayaran manual |
| 3.19 | POST | `/orders/:id/refund` | ✓ | Refund order paid (sebelum event lewat) |
| 3.20 | POST | `/scan/validate` | ✓ | Scan & validasi QR tiket |

**3.2** Body: `{ "title","artist_id","category","venue","date","poster_url","description" }` — `date` string (ISO).
→ `201` event. Status default `draft`.

**3.6** Publish → `200` event `status: "published"`.
`400` `{ error: { code: "NO_TICKET_CATEGORY" } }` jika event belum punya kategori tiket.
Saat publish, follower artist + subscriber notify-me dapat notifikasi (cek tabel `notifications`).

**3.9** Body: `{ "name", "price", "quota" }` → `201`.
**3.1 / 3.3** Tiap event punya `sales_status`, `artist_name`, `total_quota`, `total_sold`, `total_pending` (qty order pending belum expired), `total_remaining`. Detail: tiap `ticket_categories[]` + `pending`, `remaining`, `sales_status`.

**3.2 / 3.4** Validasi → `400` `VALIDATION_ERROR`: `title` kosong, `sales_end_at` > `date`, `sales_start_at` ≥ `date`, `sales_end_at` ≤ `sales_start_at`. PUT memeriksa ulang setelah digabung dengan nilai tersimpan.

**3.5 / 3.11** Event/kategori yang sudah punya order (status apa pun) → `409` `EVENT_HAS_ORDERS` / `CATEGORY_HAS_ORDERS`.

**3.9 / 3.10** `{ "name", "price", "quota" }` — `name` tidak kosong, `price` ≥ 0 (`400` `VALIDATION_ERROR`). PUT → `400` `QUOTA_BELOW_RESERVED` jika `quota < sold + pending aktif`.

**3.7a** `409 EVENT_NOT_CLOSED` bila event tidak `closed`; `400 NO_TICKET_CATEGORY` bila kategori kosong.

**3.16** `GET /dashboard` → field lama (`revenue`, `ticket_sold`, `remaining_ticket` = quota − sold − pending aktif, `popular_category`, `peak_purchase_hour`) + `kpi: { revenue, tickets_sold, pending_reserved, checked_in, revenue_7d, revenue_prev_7d, sold_7d, sold_prev_7d }` (7d = jendela bergulir 7×24 jam berdasarkan `paid_at`), `per_category[]: { event_id, event_title, category_id, name, quota, sold, pending, remaining, revenue }`, `recent_orders[]` (5 terbaru, bentuk sama dengan 3.17).

**3.22** `GET /dashboard/sales?days=30` (1–365, default 30; di luar itu `400` `VALIDATION_ERROR`) → `[{ date: "YYYY-MM-DD", tickets, revenue }]`, satu baris per hari (tanggal Asia/Jakarta, hari kosong = 0) dari order `paid` berdasarkan `paid_at`.

**3.17** `GET /orders?status=&event_id=` → kolom `orders` (termasuk `paid_at` + data pemesan) + `event_title`, `category_name`, `customer_name`, `customer_email`. Order pending lewat waktu ditandai `expired` (lazy).
**3.23** `GET /orders/:id` → baris yang sama + `tickets: [{ id, is_scanned }]`; `404` jika order tidak ada.

**3.18** Body: `{ "approve": true }`
- Approve → transaksi: order `paid`, `sold += quantity`, buat 1 tiket per quantity (QR JWT). → `200`.
- Reject → `200`, order `rejected`, kuota kembali.
- `400` jika status bukan `pending_payment`.

**3.19** `POST /orders/:id/refund` (tanpa body)
- Syarat: status `paid`, tanggal konser belum lewat.
- Efek: order `refunded`, `sold -= quantity`, tiket dihapus (QR invalid).
- `400` jika bukan `paid` / event sudah lewat.

**3.20** Body: `{ "qr_code": "<token>" }`
→ `200` `{ message: "ticket valid", ticket: {...} }`
→ `200` `ticket` = `{ id, order_id, event_id, title, date, venue, category_name }`
→ `400` `INVALID_QR` / `QR_EXPIRED` / `EVENT_ENDED`
→ `409` `ALREADY_SCANNED` (atomik: scan bersamaan hanya satu yang lolos)
→ `404` `TICKET_NOT_FOUND`

---

## 4. Customer (Auth: `customer_id`)

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 4.1 | POST | `/orders` | ✓ | Buat order (qty 1–4) |
| 4.2 | GET | `/orders/history` | ✓ | Riwayat order (+ `event_title`, `category_name`, `poster_url`, `event_date`, `venue`) |
| 4.3 | GET | `/orders/:id` | ✓ | Detail order (kolom tambahan sama dengan 4.2) |
| 4.4 | GET | `/me/level` | ✓ | Level gamifikasi dari jumlah konser berbayar |
| 4.5 | GET | `/me` | ✓ | Profil `{ id, email, name, phone, first_name, last_name, birth_date (YYYY-MM-DD), gender (L/P), avatar_url, needs_name }`. `birth_date`/`gender` yang belum diisi diambil dari pesanan terakhir akun |
| 4.6 | PATCH | `/me` | ✓ | Body `{ name }` (langkah isi nama setelah OTP, dipecah jadi depan/belakang) **atau** `{ first_name, last_name?, phone?, birth_date?, gender?, avatar_url? }` (Informasi Personal). Field yang tidak dikirim tidak diubah; `birth_date`/`gender`/`avatar_url` boleh `null`. `birth_date` 1900-01-01 s.d. hari ini, `gender` `L`/`P`, `avatar_url` hanya URL `res.cloudinary.com`. `400 VALIDATION_ERROR` + `field` |
| 4.7 | POST | `/me/avatar/sign` | ✓ | Tanda tangan upload foto profil ke Cloudinary (folder `wavy/customers`). `503 UPLOAD_NOT_CONFIGURED` tanpa env Cloudinary |

**4.1** Body: `{ "event_id", "ticket_category_id", "quantity" }` → `201`
- `400` jika kategori bukan milik event / stok kurang.
- `quantity` min 1 max 4.

**4.4** → `200` `{ attended_concerts, level, level_label }`
Level: 1 Pengunjung (0), 2 Newbie (1–2), 3 Fan (3–4), 4 Super Fan (5–9), 5 Legend (≥10).

---

## 5. Tiket (Auth: `customer_id`)

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 5.1 | GET | `/tickets` | ✓ | Wallet "My Tickets" (by owner) |
| 5.2 | GET | `/tickets/:id` | ✓ | Detail tiket + QR token |
| 5.3 | POST | `/tickets/:id/transfer` | ✓ | Transfer kepemilikan ke email customer lain |

**5.1** → `200` array tiket milik owner (bukan pemilik order).
**5.3** Body: `{ "to_email": "budi@test.com" }`
- Syarat: target customer sudah terdaftar, bukan diri sendiri, tiket belum discan, event belum lewat.
- `404` jika tiket/target tidak ada; `400` transfer ke diri sendiri / sudah discan / event selesai.

---

## 6. Marketplace Sosial (Auth: `customer_id`)

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 6.1 | POST | `/events/:id/reviews` | ✓ | Kasih rating 1–5 + komentar |
| 6.2 | GET | `/events/:id/reviews` | — | List review |
| 6.3 | GET | `/favorites` | ✓ | List artis favorit `{ artists[] }` |
| 6.6 | POST | `/favorites/artists/:id` | ✓ | Follow artist |
| 6.7 | DELETE | `/favorites/artists/:id` | ✓ | Unfollow artist |
| 6.8 | GET | `/notifications` | ✓ | List notifikasi |
| 6.9 | POST | `/notifications/:id/read` | ✓ | Tandai baca |
| 6.10 | POST | `/concerts/:id/notify-me` | ✓ | Subscribe notifikasi buka penjualan |
| 6.11 | DELETE | `/concerts/:id/notify-me` | ✓ | Batal subscribe |

**6.1** Body: `{ "rating": 5, "comment": "keren" }` → `201`
- `400` jika belum punya tiket `paid` di event itu, atau sudah pernah review.
- Rating wajib 1–5 integer; komentar opsional.

**6.8** → `200` array notifikasi (`read` boolean). **6.9** → `200` `{ message }`, `404` jika bukan milik customer.

---

## 7. Admin (Auth: `admin_id`)

Base: `/api/v1/admin`

| # | Method | Path | Auth | Deskripsi |
|---|--------|------|------|-----------|
| 7.1 | POST | `/admin/login` | — | Login admin |
| 7.1a | GET | `/admin/me` | ✓ | Profil admin dari token: `{ id, name, email }` |
| 7.2 | GET | `/admin/stats` | ✓ | KPI: `customer_count`, `event_count`, `published_event_count`, `order_count`, `paid_order_count`, `ticket_sold`, `revenue`, `orders_by_status{pending_payment,paid,expired,rejected,refunded}` (pending kedaluwarsa di-expire dulu) |
| 7.2a | GET | `/admin/stats/daily?days=30` | ✓ | Per hari WIB (1–365 hari): `[{ date, orders, tickets, revenue }]` dari order `paid` berdasarkan `paid_at`; hari kosong = 0 |
| 7.2b | GET | `/admin/stats/top-events?limit=5` | ✓ | Event terlaris (1–20): `[{ id, title, status, artist_name, tickets_sold, revenue }]`, hanya order `paid` |
| 7.2c | GET | `/admin/orders/recent?limit=8` | ✓ | Order terbaru (1–50): `[{ id, status, quantity, total_price, created_at, paid_at, event_id, event_title, customer_name }]` |
| 7.5 | — | `/admin/events`, `/admin/artists`, `/admin/orders`, … | ✓ | Lihat §3 |
| 7.6 | GET | `/admin/customers` | ✓ | List customer + order_count + spend |

**7.1** Body: `{ "email": "<email admin>", "password": "<password admin>" }` → `200` `{ access_token, admin }`.

---

## 8. Skenario Alur Transaksi Lengkap (End-to-End)

```
1. POST /admin/login                         → token admin
2. POST /auth/send-otp {customer@test.com}   → OTP masuk email
3. POST /auth/verify-otp {code}              → token customer

4. POST /admin/artists                   → artist_id
5. POST /admin/events                    → event_id (draft)
6. POST /admin/events/:id/ticket-categories → category_id
7. POST /admin/events/:id/publish        → status published

8. GET  /homepage, /concerts, /concerts/:id  → konser tampil (publik)
9. POST /favorites/artists/:artist_id        → follow (2 customer berbeda)
10. POST /concerts/:id/notify-me             → subscribe (customer lain)

11. POST /orders {event_id, category_id, qty:2}  → order_id (pending_payment)
12. POST /admin/orders/:id/verify {approve:true}
      → order paid, sold +2, 2 tiket dibuat (cek /tickets)
13. GET  /tickets                            → wallet berisi 2 tiket
14. POST /tickets/:id/transfer {to_email}    → kepemilikan pindah ke customer lain

15. POST /admin/scan/validate {qr_code}  → "ticket valid"
16. POST /admin/scan/validate {qr_code}  lagi → "ticket already scanned"

17. POST /events/:id/reviews {rating:5}      → review masuk (punya tiket paid)
18. GET  /concerts/:id                       → avg_rating, review_count terisi

19. POST /admin/orders/:id/refund        → sold turun, tiket invalid
20. GET  /admin/stats, /admin/dashboard     → admin memantau
```

## Check-list Status

- [ ] Server start tanpa error, `/health` ok
- [ ] `bun run typecheck` bersih
- [ ] Semua endpoint publik bisa diakses tanpa token
- [ ] Endpoint ber-auth menolak tanpa `Authorization` → `401`
- [ ] Rate-limit: login/OTP → `429` setelah melewati batas
- [ ] Route yang harus diblokir: transfer ke diri sendiri, review ganda, scan ulang, refund bukan `paid`, reopen event yang tidak closed → error sesuai

## Pembayaran Midtrans (Snap sandbox)

Env: `MIDTRANS_SERVER_KEY`, `MIDTRANS_CLIENT_KEY`, `MIDTRANS_IS_PRODUCTION=false`. Panduan lengkap: `wavy-next/docs/MIDTRANS.md`.

| Method | Path | Auth | Keterangan |
|--------|------|------|------------|
| POST | `/orders/:id/pay` | customer | Buat transaksi Snap → `{ token, redirect_url }`. 409 `ORDER_EXPIRED` / `ORDER_NOT_PENDING`, 503 `PAYMENT_NOT_CONFIGURED`, 502 `PAYMENT_GATEWAY_ERROR`. |
| GET | `/orders/:id/payment-status` | customer | Tanya status ke Midtrans lalu terapkan (untuk localhost tanpa webhook) → `{ status, outcome }`. |
| POST | `/payments/midtrans/notification` | — (signature) | Webhook Midtrans. 403 `INVALID_SIGNATURE` bila `signature_key` salah. Idempoten. |

- `order_id` Midtrans = `WAVY-<id order>-<acak>`, unik per percobaan; yang terakhir disimpan di `orders.payment_ref`.
- `settlement` / `capture` (fraud accept) → lunas lewat `markOrderPaid` (sama dengan approve manual admin).
- `expire` / `cancel` / `deny` dari percobaan terakhir → `expired`, kuota lepas.
- Pembayaran yang masuk **setelah** order tidak pending lagi (juga lewat `payment-status` untuk order expired):
  - order `expired` dan kuota kategori (serta kursinya, untuk kategori seat) masih tersedia → order diambil ulang dan lunas
    lewat `markOrderPaid` (outcome `paid`);
  - selain itu (kuota habis, kursi sudah diambil, order `cancelled`/`rejected`) → status order tidak berubah, pembayaran
    dicatat **perlu refund** (outcome `refund_required`).
- Aturan umum: setiap settlement Midtrans berakhir di (a) tiket order itu terbit lewat `markOrderPaid`, atau (b) baris
  `payment_refunds`. Selain kasus di bawah:
  - order **`refunded`** lalu settlement baru → alasan `after_refund` (migration 012). Notifikasi ulang untuk pembayaran yang
    dulu melunasi order itu tidak di-flag (sudah tercakup refund order).
  - order **`pending_payment`** kategori seat yang hold-nya habis dan kursinya sudah diambil pembeli lain → order `expired`
    + alasan `seats` (sebelumnya `markOrderPaid` melempar dan webhook gagal 500 tanpa jejak).
- **Pembayaran ganda**: order sudah `paid` lalu settlement Midtrans untuk `order_id` lain (dua percobaan Snap, atau sudah
  lunas lewat approve manual / simulasi) → tiket & order tetap, pembayaran itu dicatat perlu refund dengan alasan `duplicate`.
- Catatan refund ada di tabel `payment_refunds` (migration 011), satu baris per pembayaran Midtrans: `reason`
  (`quota`/`seats`/`cancelled`/`rejected`/`duplicate`/`after_refund`), `payment_ref` (UNIQUE → notifikasi berulang tidak membuat flag
  dobel), `transaction_id`, `amount`. Customer dapat satu notifikasi per pembayaran.
  - `GET /backstage/dashboard` → `refunds_required` (admin semua, EO miliknya; `id` = id refund, `order_id`).
  - Setelah dana dikembalikan di luar sistem: `POST /backstage/refunds/:id/handled`
    body `{ internal_note, customer_message? }` — `internal_note` wajib (maks 500, hanya admin/EO),
    `customer_message` opsional (maks 500, tampil ke customer). Kedua kali → 409 `REFUND_NOT_REQUIRED`.
  - Customer: `GET /orders/:id` dan `/orders/history` membawa `refunds: [{ id, reason, amount, created_at, handled_at,
    customer_message }]`. `internal_note` tidak pernah dikirim ke API customer.
- Test: `tests/payment.test.ts`, `tests/late-payment.test.ts` (Midtrans di-mock).

## Rekening & Informasi Legal EO (migration 007)

Terapkan dulu: `bun scripts/migrate.ts` (membuat `organizer_bank_accounts`, `organizer_legal`, `organizer_legal_documents`).

| Method | Path | Auth | Keterangan |
|--------|------|------|------------|
| GET | `/backstage/bank-account` | EO | Rekening pencairan; nomor hanya `account_number_last4`. `null` bila belum ada |
| PUT | `/backstage/bank-account` | EO | `{bank_name, account_holder, account_number, branch (≤30), city}`; `account_number` boleh `""` saat mengubah |
| GET | `/backstage/legal` | EO | `{status: unverified\|pending\|verified\|needs_revision, entity_type, fields, documents[]}` |
| POST | `/backstage/legal` | EO | `multipart/form-data`: `entity_type`, `declaration=true`, field KTP/NPWP/Anggaran Dasar/NIB + `ktp_file`/`npwp_file`/`deed_file`/`nib_file` (PDF/JPG/PNG ≤ 2 MB, dicek dari isi file). Status → `pending`; 409 `LEGAL_LOCKED` saat pending/verified |
| GET | `/backstage/legal/documents/:kind` | EO | Unduh dokumen sendiri (`attachment`, `no-store`) |
| GET | `/admin/organizers/:id/legal` | Admin | Data legal EO |
| GET | `/admin/organizers/:id/legal/documents/:kind` | Admin | Unduh dokumen EO |
| POST | `/admin/organizers/:id/legal/review` | Admin | `{decision: verified\|needs_revision, note}` (note wajib ≥ 5 karakter untuk perbaikan); hanya dari `pending` |

Dokumen disimpan di database (bytea), bukan di Cloudinary/CDN publik.

## Venue 3D & pemilih section (migration 008)

Layout venue disimpan sebagai data di `venue_templates.layout` (bentuk: `src/modules/venue/venue.layout.ts`).
Migration 008 mengisi 2 template: `stadium-outdoor` (Stadion Outdoor) dan `arena-indoor` (Arena Indoor).
Section = potongan tribun (A1..An, B1..Bn) atau blok floor (VIP-1, FES-1, ...). Kuota tetap per kategori.

| Method | Path | Auth | Isi |
|---|---|---|---|
| GET | `/concerts/:id/venue` | publik | `{ template: {key,name,layout} \| null, sections: [{key, category_id}], categories: [...], sales_status }`; kategori nonaktif tidak dikirim |
| GET | `/backstage/venue-templates` | backstage | daftar template |
| GET | `/backstage/events/:id/venue` | backstage (scope EO) | `{ template_key, sections }` |
| PUT | `/backstage/events/:id/venue` | backstage (scope EO) | body `{ template_key: string \| null, sections: [{key, category_id}] }`, mengganti seluruh mapping |

Aturan (400 `VALIDATION_ERROR`): template harus ada, key section harus ada di template, satu section satu kategori,
kategori harus milik event yang sama (juga FK komposit di DB), `template_key: null` tanpa section. EO lain: 403 `NOT_OWNER`.
Seed demo: Garuda Listrik (stadion, semua status section) dan Kopi Pagi Jazz Night (arena, habis).

## Kursi bernomor (migration 009)

Kategori `selection_mode = 'seat'`: kursi dibuat dari layout template untuk section yang dipetakan ke kategori itu;
kuota kategori = jumlah kursinya. Kategori `section` tetap seperti sebelumnya; satu event boleh campur.

| Method | Path | Auth | Isi |
|---|---|---|---|
| GET | `/concerts/:id/seats?section=A10` | publik | `{ section, sold: [[baris, kursi]], held: [[baris, kursi]] }` |
| GET | `/concerts/:id/seats/hold` | customer | hold milik customer yang belum jadi order: `{ category_id, expires_at, seats }` |
| POST | `/concerts/:id/seats/hold` | customer | body `{ seats: [{section,row,seat}] }`, mengganti seluruh hold, berlaku 10 menit; `[]` = lepas |
| DELETE | `/concerts/:id/seats/hold` | customer | lepas hold |

- Hold mengikuti aturan `POST /orders`: EO aktif (`ORGANIZER_SUSPENDED`), event published & dalam tenggat
  (`SALES_CLOSED` / `SALES_ENDED` / `SALES_NOT_STARTED`), kategori aktif (`CATEGORY_INACTIVE`) dan dalam periode jualnya
  (`CATEGORY_NOT_ON_SALE`). Maks 4 kursi, satu kategori; kursi diambil orang lain → 409 `SEAT_TAKEN`.
- `POST /orders` kategori seat wajib `seats` = kursi yang sedang ditahan (`SEATS_REQUIRED`, `SEAT_HOLD_EXPIRED`).
- Test: `tests/venue-seats.test.ts`.

### Hold demo (database lokal)

Hold dari `seed-demo-v3` hanya berlaku 10 menit; setelah itu peta Garuda Listrik hanya menampilkan kursi terjual.
Untuk demo/screenshot, buat ulang hold-nya:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/wavy_local DATABASE_SSL=disable bun scripts/demo-holds.ts
DATABASE_URL=... bun scripts/demo-holds.ts --minutes=30   # berlaku 30 menit (1–120)
```

- Menghidupkan lagi order pending demo Pembeli Demo Tiga (Kursi Tengah, A10 baris 2 kursi 11–12) beserta hold kursinya.
- **Hanya host lokal** (`localhost` / `127.0.0.1` / `::1`); `DATABASE_URL` ke Neon atau host lain ditolak sebelum
  koneksi dibuat, jadi `bun scripts/demo-holds.ts` dengan `.env` biasa tidak mengubah apa pun.
- Ditolak juga bila kursi demo sudah terjual ke order lain atau sedang ditahan pembeli lain. Satu transaksi.
