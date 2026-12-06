import type { Sql, TransactionSql } from "postgres";
import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { BackstageActor } from "../../middleware/auth.middleware";
import { eventFor } from "../backoffice/backoffice.service";
import { concertService } from "../concert/concert.service";
import { sectionKeys, venueLayoutSchema, type VenueLayout } from "./venue.layout";
import type { VenueMappingInput } from "./venue.schema";
import { rollbackOnFail, SeatRollback, syncSeats } from "./seat.service";

export type VenueTemplate = { key: string; name: string; layout: VenueLayout };
type SectionMap = { key: string; category_id: number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = Sql<any> | TransactionSql<any>;

// `db` = tx saat dipanggil di dalam transaksi: jangan ambil koneksi lain dari pool (bisa deadlock bila pool kecil)
async function templates(db: Db = sql): Promise<VenueTemplate[]> {
  const rows = await db<{ key: string; name: string; layout: unknown }[]>`
    SELECT key, name, layout FROM venue_templates ORDER BY name
  `;
  // layout di DB divalidasi tiap baca: template rusak tidak pernah sampai ke klien
  return rows.flatMap((r) => {
    const parsed = venueLayoutSchema.safeParse(r.layout);
    if (!parsed.success) {
      console.error(`[venue] layout template ${r.key} tidak valid:`, parsed.error.issues[0]?.message);
      return [];
    }
    return [{ key: r.key, name: r.name, layout: parsed.data }];
  });
}

async function templateByKey(key: string, db: Db = sql): Promise<VenueTemplate | null> {
  return (await templates(db)).find((t) => t.key === key) ?? null;
}

const sectionsOf = (eventId: number) => sql<SectionMap[]>`
  SELECT section_key AS key, ticket_category_id::int AS category_id
  FROM event_venue_sections WHERE event_id = ${eventId} ORDER BY section_key
`;

export const venueService = {
  listTemplates: async (): Promise<Result<VenueTemplate[]>> => ok(await templates()),

  /**
   * GET /concerts/:id/venue (publik): layout + mapping + data kategori dari perhitungan kuota yang sama dengan
   * detail konser (sisa kuota, status/periode jual). Kategori nonaktif tidak dikirim, jadi section-nya tampil
   * sebagai belum dipetakan. Event tanpa template -> template null (klien memakai tampilan daftar).
   */
  async publicVenue(eventId: number) {
    const detail = await concertService.detail(eventId);
    if (!detail.ok) return detail;
    const { ticket_categories, sales_status } = detail.data;
    const [ev] = await sql<{ venue_template: string | null }[]>`SELECT venue_template FROM events WHERE id = ${eventId}`;
    const template = ev?.venue_template ? await templateByKey(ev.venue_template) : null;
    const visible = new Set(ticket_categories.map((c) => Number(c.id)));
    const sections = template ? (await sectionsOf(eventId)).filter((s) => visible.has(s.category_id)) : [];
    return ok({
      template,
      sections,
      sales_status,
      categories: ticket_categories.map((c) => ({
        id: Number(c.id),
        name: c.name,
        price: c.price,
        quota: c.quota,
        remaining: c.remaining,
        benefits: c.benefits,
        sales_status: c.sales_status,
        sales_start_at: c.sales_start_at,
        sales_end_at: c.sales_end_at,
        selection_mode: c.selection_mode ?? "section",
      })),
    });
  },

  async getMapping(actor: BackstageActor, eventId: number) {
    const access = await eventFor(actor, eventId);
    if (!access.ok) return access;
    const [ev] = await sql<{ venue_template: string | null }[]>`SELECT venue_template FROM events WHERE id = ${eventId}`;
    return ok({ template_key: ev.venue_template, sections: await sectionsOf(eventId) });
  },

  /**
   * PUT /backstage/events/:id/venue: ganti template + seluruh mapping dalam satu transaksi (row lock event).
   * Aturan: template harus ada; key section harus ada di layout template; satu section satu kategori;
   * kategori harus milik event ini (dicek di sini dan ditegakkan FK komposit di DB). Template null = hapus venue.
   */
  async setMapping(actor: BackstageActor, eventId: number, input: VenueMappingInput) {
    return rollbackOnFail(() => sql.begin(async (tx): Promise<Result<{ template_key: string | null; sections: SectionMap[] }>> => {
      const access = await eventFor(actor, eventId, tx, true);
      if (!access.ok) return access;
      const sections = input.sections;
      let layout: VenueLayout | null = null;
      if (input.template_key === null) {
        if (sections.length)
          return fail(400, "sections: event tanpa template venue tidak punya section", "VALIDATION_ERROR", { field: "sections" });
      } else {
        const template = await templateByKey(input.template_key, tx);
        if (!template)
          return fail(400, "template_key: template venue tidak ditemukan", "VALIDATION_ERROR", { field: "template_key" });
        layout = template.layout;
        const valid = new Set(sectionKeys(template.layout));
        const unknown = sections.find((s) => !valid.has(s.key));
        if (unknown)
          return fail(400, `sections: section ${unknown.key} tidak ada di template ini`, "VALIDATION_ERROR", { field: "sections" });
      }
      const seen = new Set<string>();
      for (const s of sections) {
        if (seen.has(s.key))
          return fail(400, `sections: section ${s.key} dipetakan dua kali`, "VALIDATION_ERROR", { field: "sections" });
        seen.add(s.key);
      }
      const categoryIds = [...new Set(sections.map((s) => s.category_id))];
      if (categoryIds.length) {
        const owned = await tx<{ id: number }[]>`
          SELECT id FROM ticket_categories WHERE event_id = ${eventId} AND id IN ${tx(categoryIds)}
        `;
        if (owned.length !== categoryIds.length)
          return fail(400, "sections: kategori harus milik event ini", "VALIDATION_ERROR", { field: "sections" });
      }
      // ganti template = posisi semua kursi berubah walau nomornya sama: tidak boleh bila ada kursi terjual/ditahan
      const [cur] = await tx<{ venue_template: string | null }[]>`SELECT venue_template FROM events WHERE id = ${eventId}`;
      if ((cur?.venue_template ?? null) !== input.template_key) {
        const taken = await tx<{ section_key: string }[]>`
          SELECT DISTINCT s.section_key FROM event_seats s
          WHERE s.event_id = ${eventId}
            AND (s.status = 'sold' OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()))
          ORDER BY 1
        `;
        if (taken.length)
          return fail(409, `seats already sold or held in section ${taken.map((t) => t.section_key).join(", ")}`, "SEATS_SOLD", {
            sections: taken.map((t) => t.section_key),
          });
        // template baru: kursi lama dibuat ulang dari layout baru
        await tx`DELETE FROM event_seats WHERE event_id = ${eventId}`;
      }
      // kursi (kategori seat): tolak bila kursi terjual/ditahan ikut berubah, lalu buang kursi yang tidak dipakai lagi
      const pruned = await syncSeats(tx, eventId, sections, layout, "check+prune");
      if (!pruned.ok) return pruned;
      await tx`UPDATE events SET venue_template = ${input.template_key}, updated_at = now() WHERE id = ${eventId}`;
      // diff (bukan hapus semua): kursi yang tetap di section yang sama tidak ikut terhapus (FK kursi -> section)
      const keep = sections.map((s) => s.key);
      if (keep.length) await tx`DELETE FROM event_venue_sections WHERE event_id = ${eventId} AND section_key NOT IN ${tx(keep)}`;
      else await tx`DELETE FROM event_venue_sections WHERE event_id = ${eventId}`;
      for (const s of sections) {
        await tx`INSERT INTO event_venue_sections (event_id, section_key, ticket_category_id)
                 VALUES (${eventId}, ${s.key}, ${s.category_id})
                 ON CONFLICT (event_id, section_key) DO UPDATE SET ticket_category_id = EXCLUDED.ticket_category_id`;
      }
      const filled = await syncSeats(tx, eventId, sections, layout, "fill");
      if (!filled.ok) throw new SeatRollback(filled);
      const saved = await tx<SectionMap[]>`
        SELECT section_key AS key, ticket_category_id::int AS category_id
        FROM event_venue_sections WHERE event_id = ${eventId} ORDER BY section_key
      `;
      return ok({ template_key: input.template_key, sections: saved });
    }));
  },
};
