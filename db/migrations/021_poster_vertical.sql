-- Penanda poster vertikal asli (bukan banner landscape yang dibingkai latar blur). Carousel home (featured_events)
-- hanya memakai event berposter vertikal asli bila ada; kalau belum ada satu pun, kembali ke 6 event terdekat.
-- Diisi oleh scripts/update-loket-posters.ts & refresh-events-loket.ts.
-- File ini tidak diedit setelah di-merge; perubahan = 022_...

ALTER TABLE events
  ADD COLUMN poster_vertical boolean NOT NULL DEFAULT false;
