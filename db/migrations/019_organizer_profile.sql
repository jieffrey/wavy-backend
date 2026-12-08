-- Profil publik Event Creator (Pengaturan Akun EO -> halaman /organizer/:slug).
--   slug              tautan singkat profil; NULL = profil dibuka lewat id. Diisi dari nama untuk EO lama.
--   slug_changed_at   diisi saat EO mengganti tautan singkat sendiri; setelah itu terkunci (hanya sekali).
--   avatar_url        foto profil (Cloudinary, folder wavy/organizers); '' = placeholder
--   banner_url        banner profil (Cloudinary); '' = placeholder
--   featured_event_id event unggulan milik EO sendiri (dicek di service); event dihapus -> NULL
-- Sumber data tunggal: nama & nomor ponsel tetap kolom name & whatsapp yang sudah ada.
-- File ini tidak diedit setelah di-merge; perubahan = 020_...

ALTER TABLE organizers
  ADD COLUMN slug              text,
  ADD COLUMN slug_changed_at   timestamptz,
  ADD COLUMN avatar_url        text NOT NULL DEFAULT '' CHECK (avatar_url = '' OR (avatar_url ~ '^https://' AND char_length(avatar_url) <= 1000)),
  ADD COLUMN banner_url        text NOT NULL DEFAULT '' CHECK (banner_url = '' OR (banner_url ~ '^https://' AND char_length(banner_url) <= 1000)),
  ADD COLUMN address           text NOT NULL DEFAULT '' CHECK (char_length(address) <= 300),
  ADD COLUMN about             text NOT NULL DEFAULT '' CHECK (char_length(about) <= 1000),
  ADD COLUMN featured_event_id bigint REFERENCES events (id) ON DELETE SET NULL,
  ADD COLUMN twitter           text NOT NULL DEFAULT '' CHECK (twitter ~ '^[A-Za-z0-9_]{0,15}$'),
  ADD COLUMN instagram         text NOT NULL DEFAULT '' CHECK (instagram ~ '^[A-Za-z0-9._]{0,30}$'),
  ADD COLUMN facebook_url      text NOT NULL DEFAULT '' CHECK (facebook_url = '' OR (facebook_url ~ '^https://' AND char_length(facebook_url) <= 300));

-- EO lama: slug dari nama + id (selalu unik), mis. "gelombang-kreatif-2"; nama tanpa huruf/angka -> "eo-<id>"
UPDATE organizers o
SET slug = CASE
  WHEN c.slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$' AND c.slug ~ '[a-z]' AND c.slug !~ '--' THEN c.slug
  ELSE 'eo-' || o.id
END
FROM (
  SELECT id, rtrim(left(CASE WHEN s ~ '[a-z]' THEN s ELSE 'eo-' || s END, 30), '-') || '-' || id AS slug
  FROM (SELECT id, btrim(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), '-') AS s FROM organizers) n
) c
WHERE c.id = o.id;

-- huruf kecil, angka, strip; 3-40 karakter; minimal satu huruf supaya tidak bentrok dengan id angka
ALTER TABLE organizers
  ADD CONSTRAINT organizers_slug_format
  CHECK (slug IS NULL OR (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$' AND slug ~ '[a-z]' AND slug !~ '--'));

CREATE UNIQUE INDEX organizers_slug_unique ON organizers (slug) WHERE slug IS NOT NULL;
