-- Pemilihan PER KURSI (di atas 008_venue_sections). Mode per section tetap ada.
--   ticket_categories.selection_mode — 'section' (pilih section, kuota per kategori) atau 'seat' (pilih kursi bernomor).
--                                      Satu event boleh campur.
--   event_seats   — kursi per event, dibuat dari layout template untuk section yang dipetakan ke kategori bertipe seat.
--                   Kursi dikenali (section_key, row_no, seat_no). status: available | sold (ditahan = baris di seat_holds).
--   seat_holds    — penahanan kursi 10 menit. PRIMARY KEY (seat_id) = satu kursi hanya bisa ditahan satu pihak:
--                   klik bersamaan -> satu INSERT berhasil, lainnya konflik. Hold kedaluwarsa (expires_at <= now())
--                   dianggap tidak ada dan dihapus saat kursi itu ditahan lagi. Hold yang sudah jadi order
--                   (order_id terisi) ikut masa berlaku order; batal/tolak/expired melepasnya.
--   order_holders.seat_id, tickets.seat_id — pemegang tiket ke-n dipasangkan dengan kursi ke-n.
-- File ini tidak diedit setelah di-merge; perubahan = 010_...

ALTER TABLE ticket_categories
  ADD COLUMN selection_mode text NOT NULL DEFAULT 'section' CHECK (selection_mode IN ('section', 'seat'));

CREATE TABLE event_seats (
  id                 bigserial PRIMARY KEY,
  event_id           bigint NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  section_key        text NOT NULL CHECK (section_key ~ '^[A-Za-z0-9-]{1,20}$'),
  row_no             int NOT NULL CHECK (row_no BETWEEN 1 AND 200),
  seat_no            int NOT NULL CHECK (seat_no BETWEEN 1 AND 500),
  ticket_category_id bigint NOT NULL,
  status             text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'sold')),
  order_id           bigint REFERENCES orders (id) ON DELETE SET NULL,
  CONSTRAINT event_seats_position_key UNIQUE (event_id, section_key, row_no, seat_no),
  -- kursi selalu milik section yang dipetakan di event yang sama; hapus mapping = hapus kursinya (service
  -- menolak lebih dulu bila ada kursi terjual/ditahan)
  CONSTRAINT event_seats_section_fkey FOREIGN KEY (event_id, section_key)
    REFERENCES event_venue_sections (event_id, section_key) ON DELETE CASCADE,
  CONSTRAINT event_seats_category_fkey FOREIGN KEY (ticket_category_id, event_id)
    REFERENCES ticket_categories (id, event_id) ON DELETE CASCADE,
  CONSTRAINT event_seats_sold_order CHECK ((status = 'sold') = (order_id IS NOT NULL))
);
CREATE INDEX idx_event_seats_section ON event_seats (event_id, section_key);
CREATE INDEX idx_event_seats_category ON event_seats (ticket_category_id);
CREATE INDEX idx_event_seats_order ON event_seats (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE seat_holds (
  seat_id     bigint PRIMARY KEY REFERENCES event_seats (id) ON DELETE CASCADE,
  event_id    bigint NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  customer_id bigint NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  order_id    bigint REFERENCES orders (id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_seat_holds_customer ON seat_holds (event_id, customer_id);
CREATE INDEX idx_seat_holds_order ON seat_holds (order_id) WHERE order_id IS NOT NULL;

ALTER TABLE order_holders ADD COLUMN seat_id bigint REFERENCES event_seats (id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN seat_id bigint REFERENCES event_seats (id) ON DELETE SET NULL;
-- satu kursi = paling banyak satu tiket berlaku (tiket refund dihapus)
CREATE UNIQUE INDEX tickets_seat_key ON tickets (seat_id) WHERE seat_id IS NOT NULL;
