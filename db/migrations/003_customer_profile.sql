-- Wavy — profil pelanggan (halaman Informasi Personal di wavy-next /me).
-- Kolom `name` tetap sumber nama lengkap untuk order, backstage, dan alur "isi nama" setelah OTP;
-- first_name/last_name disimpan terpisah supaya form nama depan/belakang tidak perlu menebak pemisahan.
-- File ini tidak diedit setelah di-merge; perubahan = 004_...

ALTER TABLE customers
  ADD COLUMN first_name  text CHECK (first_name IS NULL OR char_length(first_name) <= 80),
  ADD COLUMN last_name   text CHECK (last_name IS NULL OR char_length(last_name) <= 80),
  ADD COLUMN birth_date  date CHECK (birth_date IS NULL OR birth_date >= DATE '1900-01-01'),
  ADD COLUMN gender      text CHECK (gender IS NULL OR gender IN ('L', 'P')),   -- L = laki-laki, P = perempuan
  ADD COLUMN avatar_url  text CHECK (avatar_url IS NULL OR char_length(avatar_url) <= 500);

-- Isi nama depan/belakang dari nama lengkap yang sudah ada: kata pertama = depan, sisanya = belakang.
UPDATE customers
SET first_name = split_part(btrim(name), ' ', 1),
    last_name  = NULLIF(btrim(substr(btrim(name), char_length(split_part(btrim(name), ' ', 1)) + 1)), '')
WHERE name IS NOT NULL AND btrim(name) <> '';
