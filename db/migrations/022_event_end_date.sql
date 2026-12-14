-- Jam selesai event (opsional), ditampilkan sebagai rentang "20:00 - 22:30 WIB" di detail event.
-- NULL = belum diisi: klien hanya menampilkan jam mulai. Aturan "event selesai" (date + 1 hari) tidak berubah.
-- Gambar denah kursi memakai kolom events.seatmap yang sudah ada (JSON { name, images[] }, 001_init).
-- File ini tidak diedit setelah di-merge; perubahan = 023_...

ALTER TABLE events
  ADD COLUMN end_date timestamptz,
  ADD CONSTRAINT events_end_date_check CHECK (end_date IS NULL OR end_date > date);
