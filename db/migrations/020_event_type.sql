-- Tipe event (filter "Semua Tipe" di /concerts, mengikuti LOKET), terpisah dari kolom category (topik: Musik, Komedi, ...).
-- Slug tetap; label id/en ada di frontend (messages EventTypes). Daftar sama dengan src/utils/event-types.ts.
-- File ini tidak diedit setelah di-merge; perubahan = 021_...

ALTER TABLE events
  ADD COLUMN event_type text NOT NULL DEFAULT 'lainnya'
    CONSTRAINT events_event_type_check CHECK (event_type IN (
      'balapan', 'festival', 'komunitas', 'konferensi', 'konser', 'lainnya',
      'pertunjukan', 'sesi-olahraga', 'tur', 'turnamen', 'workshop'
    ));

-- event lama: tebak dari category (nilai bebas yang dipakai sebelumnya)
UPDATE events SET event_type = CASE
  WHEN category ~* '(festival|expo|pameran|bazaar)' THEN 'festival'
  WHEN category ~* '(music|musik|concert|konser|jazz|k-?pop|rock|pop|edm)' THEN 'konser'
  WHEN category ~* '(comedy|komedi|teater|theater|musikal|pertunjukan)' THEN 'pertunjukan'
  WHEN category ~* '(workshop|kelas|pelatihan|training)' THEN 'workshop'
  WHEN category ~* '(conference|konferensi|seminar|summit|business|bisnis)' THEN 'konferensi'
  WHEN category ~* '(run|lari|olahraga|sport)' THEN 'sesi-olahraga'
  ELSE 'lainnya'
END;

CREATE INDEX idx_events_event_type ON events (event_type);
