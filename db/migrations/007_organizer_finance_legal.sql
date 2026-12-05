-- Wavy — Rekening & Informasi Legal Event Creator (backstage EO: /backstage/bank-account, /backstage/legal).
-- Dokumen legal (KTP, NPWP, Anggaran Dasar, NIB) disimpan di database (bytea), BUKAN di CDN publik:
-- hanya bisa diunduh lewat endpoint ber-autentikasi oleh EO pemiliknya atau admin.
-- File ini tidak diedit setelah di-merge; perubahan = 005_...

-- Satu rekening pencairan per EO.
CREATE TABLE organizer_bank_accounts (
  organizer_id    bigint PRIMARY KEY REFERENCES organizers (id) ON DELETE CASCADE,
  bank_name       text NOT NULL CHECK (char_length(bank_name) BETWEEN 2 AND 60),
  account_holder  text NOT NULL CHECK (char_length(account_holder) BETWEEN 2 AND 100),
  account_number  text NOT NULL CHECK (account_number ~ '^[0-9]{5,20}$'),
  branch          text NOT NULL CHECK (char_length(branch) BETWEEN 2 AND 30),
  city            text NOT NULL CHECK (char_length(city) BETWEEN 2 AND 60),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Pengajuan informasi legal. Tidak ada baris = "Belum Terverifikasi".
-- pending = Menunggu Verifikasi (terkunci untuk EO), verified = Terverifikasi (hanya admin),
-- needs_revision = Perlu Perbaikan (EO boleh mengirim ulang).
CREATE TABLE organizer_legal (
  organizer_id     bigint PRIMARY KEY REFERENCES organizers (id) ON DELETE CASCADE,
  entity_type      text NOT NULL CHECK (entity_type IN ('individual', 'company')),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'needs_revision')),
  ktp_number       text CHECK (ktp_number IS NULL OR ktp_number ~ '^[0-9]{16}$'),
  ktp_name         text CHECK (ktp_name IS NULL OR char_length(ktp_name) <= 120),
  ktp_address      text CHECK (ktp_address IS NULL OR char_length(ktp_address) <= 300),
  npwp_number      text CHECK (npwp_number IS NULL OR npwp_number ~ '^[0-9]{15,16}$'),
  npwp_name        text CHECK (npwp_name IS NULL OR char_length(npwp_name) <= 120),
  npwp_address     text CHECK (npwp_address IS NULL OR char_length(npwp_address) <= 300),
  deed_number      text CHECK (deed_number IS NULL OR char_length(deed_number) <= 60),
  deed_name        text CHECK (deed_name IS NULL OR char_length(deed_name) <= 120),
  deed_address     text CHECK (deed_address IS NULL OR char_length(deed_address) <= 300),
  nib_number       text CHECK (nib_number IS NULL OR nib_number ~ '^[0-9]{13}$'),
  review_note      text NOT NULL DEFAULT '' CHECK (char_length(review_note) <= 500),
  declared_at      timestamptz NOT NULL,                 -- centang pernyataan kebenaran dokumen
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  reviewed_at      timestamptz,
  reviewed_by      bigint REFERENCES admins (id) ON DELETE SET NULL,
  -- Individu wajib KTP; Badan Hukum wajib NPWP, Anggaran Dasar, dan NIB
  CONSTRAINT organizer_legal_individual CHECK (
    entity_type <> 'individual' OR (ktp_number IS NOT NULL AND ktp_name IS NOT NULL AND ktp_address IS NOT NULL)
  ),
  CONSTRAINT organizer_legal_company CHECK (
    entity_type <> 'company' OR (npwp_number IS NOT NULL AND npwp_name IS NOT NULL AND npwp_address IS NOT NULL
      AND deed_number IS NOT NULL AND deed_name IS NOT NULL AND deed_address IS NOT NULL AND nib_number IS NOT NULL)
  )
);

CREATE INDEX organizer_legal_status_idx ON organizer_legal (status);

-- Satu file per jenis dokumen per EO (PDF/JPG/PNG, maks 2 MB).
CREATE TABLE organizer_legal_documents (
  organizer_id  bigint NOT NULL REFERENCES organizers (id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('ktp', 'npwp', 'deed', 'nib')),
  file_name     text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 200),
  mime_type     text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes    integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  content       bytea NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organizer_id, kind)
);
