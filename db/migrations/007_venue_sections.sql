-- Venue 3D & pemilih section (fitur venue pemetaan section -> kategori tiket).
--   venue_templates       — layout venue sebagai DATA (jsonb; bentuk = src/modules/venue/venue.layout.ts)
--   events.venue_template — template yang dipakai event (NULL = tanpa venue, pelanggan memakai tampilan daftar)
--   event_venue_sections  — section key -> kategori tiket milik event YANG SAMA (FK komposit ke ticket_categories)
-- Section yang tidak ada di tabel = belum dipetakan (tampil redup). Kuota tetap per kategori (order per kategori);
-- section hanya cara memilih kategori, tidak ada kursi bernomor.
-- File ini tidak diedit setelah di-merge; perubahan = 008_...

CREATE TABLE venue_templates (
  key        text PRIMARY KEY CHECK (key ~ '^[a-z0-9-]{1,40}$'),
  name       text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 60),
  layout     jsonb NOT NULL CHECK (jsonb_typeof(layout) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE events ADD COLUMN venue_template text REFERENCES venue_templates (key) ON UPDATE CASCADE;

CREATE TABLE event_venue_sections (
  event_id           bigint NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  section_key        text NOT NULL CHECK (section_key ~ '^[A-Za-z0-9-]{1,20}$'),
  ticket_category_id bigint NOT NULL,
  PRIMARY KEY (event_id, section_key),
  CONSTRAINT event_venue_sections_category_fkey FOREIGN KEY (ticket_category_id, event_id)
    REFERENCES ticket_categories (id, event_id) ON DELETE CASCADE
);
CREATE INDEX idx_event_venue_sections_category ON event_venue_sections (ticket_category_id);

-- Stadion Outdoor: lapangan oval besar, panggung di sisi barat, 2 tingkat (A 20 section, B 24 section),
-- floor depan panggung: VIP 2 blok, Festival 3 blok.
INSERT INTO venue_templates (key, name, layout) VALUES ('stadium-outdoor', 'Stadion Outdoor', '{
  "version": 1, "kind": "stadium", "rx": 66, "rz": 44,
  "stage": { "angle": 180, "width": 40, "depth": 14, "screen": { "width": 34, "height": 12 } },
  "tiers": [
    { "key": "lower", "label": "Tribun Bawah", "prefix": "A", "sections": 20, "rows": 14, "gap": 6, "depth": 16, "base": 2, "rise": 0.45, "skip_arc": 80 },
    { "key": "upper", "label": "Tribun Atas", "prefix": "B", "sections": 24, "rows": 16, "gap": 3, "depth": 18, "base": 12, "rise": 0.6, "skip_arc": 104 }
  ],
  "floor": [
    { "key": "VIP-1", "label": "VIP Floor Kiri", "x": -40, "z": -10, "w": 14, "d": 18 },
    { "key": "VIP-2", "label": "VIP Floor Kanan", "x": -40, "z": 10, "w": 14, "d": 18 },
    { "key": "FES-1", "label": "Festival Kiri", "x": -18, "z": -12, "w": 24, "d": 22 },
    { "key": "FES-2", "label": "Festival Kanan", "x": -18, "z": 12, "w": 24, "d": 22 },
    { "key": "FES-3", "label": "Festival Belakang", "x": 10, "z": 0, "w": 26, "d": 46 }
  ]
}');

-- Arena Indoor: oval kecil, panggung di sisi barat, 2 tingkat (A 14, B 16), floor VIP 2 blok + Festival.
INSERT INTO venue_templates (key, name, layout) VALUES ('arena-indoor', 'Arena Indoor', '{
  "version": 1, "kind": "arena", "rx": 30, "rz": 20,
  "stage": { "angle": 180, "width": 20, "depth": 8, "screen": { "width": 16, "height": 7 } },
  "tiers": [
    { "key": "lower", "label": "Tribun Bawah", "prefix": "A", "sections": 14, "rows": 10, "gap": 3, "depth": 10, "base": 1, "rise": 0.55, "skip_arc": 90 },
    { "key": "upper", "label": "Tribun Atas", "prefix": "B", "sections": 16, "rows": 10, "gap": 2, "depth": 11, "base": 9, "rise": 0.7, "skip_arc": 116 }
  ],
  "floor": [
    { "key": "VIP-1", "label": "VIP Floor Kiri", "x": -16, "z": -6, "w": 8, "d": 11 },
    { "key": "VIP-2", "label": "VIP Floor Kanan", "x": -16, "z": 6, "w": 8, "d": 11 },
    { "key": "FES-1", "label": "Festival", "x": -1, "z": 0, "w": 16, "d": 28 }
  ]
}');
