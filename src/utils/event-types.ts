// Tipe event (migration 020, CHECK events_event_type_check). Urutan = urutan di filter "Semua Tipe".
export const EVENT_TYPES = [
  "balapan",
  "festival",
  "komunitas",
  "konferensi",
  "konser",
  "lainnya",
  "pertunjukan",
  "sesi-olahraga",
  "tur",
  "turnamen",
  "workshop",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
