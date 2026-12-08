import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { BackstageActor } from "../../middleware/auth.middleware";
import type { ProfileImagesInput, ProfileInput } from "./profile.schema";
import { TIERS, progressTo, tierOf, type TierKey, type TierTargets } from "./tier.config";

// Pengaturan Akun EO + Tier Saya. Hanya EO; admin -> 403.

const organizerOnly = (actor: BackstageActor): Result<number> =>
  actor.role === "organizer" ? ok(actor.organizerId) : fail(403, "only event creators have an organizer profile", "FORBIDDEN");

export type OrganizerProfile = {
  id: number;
  name: string;
  email: string;
  email_verified: boolean;
  whatsapp: string;
  slug: string | null;
  slug_locked: boolean;
  avatar_url: string;
  banner_url: string;
  address: string;
  about: string;
  featured_event_id: number | null;
  twitter: string;
  instagram: string;
  facebook_url: string;
  created_at: Date;
  /** event milik EO yang boleh dijadikan Featured Event (terbit / ditutup) */
  events: { id: number; title: string; date: Date }[];
};

async function loadProfile(id: number): Promise<OrganizerProfile> {
  const [o] = await sql<(Omit<OrganizerProfile, "email_verified" | "slug_locked" | "events"> & { email_verified_at: Date | null; slug_changed_at: Date | null })[]>`
    SELECT id, name, email, email_verified_at, whatsapp, slug, slug_changed_at, avatar_url, banner_url, address, about,
           featured_event_id::int AS featured_event_id, twitter, instagram, facebook_url, created_at
    FROM organizers WHERE id = ${id}
  `;
  const events = await sql<{ id: number; title: string; date: Date }[]>`
    SELECT id, title, date FROM events
    WHERE organizer_id = ${id} AND status IN ('published', 'closed')
    ORDER BY date DESC, id DESC
  `;
  const { email_verified_at, slug_changed_at, ...rest } = o;
  return { ...rest, email_verified: !!email_verified_at, slug_locked: !!slug_changed_at, events };
}

export const profileService = {
  async get(actor: BackstageActor): Promise<Result<OrganizerProfile>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    return ok(await loadProfile(owner.data));
  },

  async update(actor: BackstageActor, input: ProfileInput): Promise<Result<OrganizerProfile>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    if (input.featured_event_id !== null) {
      const [ev] = await sql<{ organizer_id: number; status: string }[]>`
        SELECT organizer_id::int AS organizer_id, status FROM events WHERE id = ${input.featured_event_id}
      `;
      if (!ev || ev.organizer_id !== owner.data || ev.status === "draft")
        return fail(400, "featured_event_id: choose one of your published events", "VALIDATION_ERROR", { field: "featured_event_id" });
    }
    await sql`
      UPDATE organizers SET
        name = ${input.name}, whatsapp = ${input.whatsapp}, address = ${input.address}, about = ${input.about},
        featured_event_id = ${input.featured_event_id}, twitter = ${input.twitter}, instagram = ${input.instagram},
        facebook_url = ${input.facebook_url}, updated_at = now()
      WHERE id = ${owner.data}
    `;
    return ok(await loadProfile(owner.data));
  },

  async updateImages(actor: BackstageActor, input: ProfileImagesInput): Promise<Result<OrganizerProfile>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    await sql`
      UPDATE organizers SET
        avatar_url = ${input.avatar_url ?? sql`avatar_url`},
        banner_url = ${input.banner_url ?? sql`banner_url`},
        updated_at = now()
      WHERE id = ${owner.data}
    `;
    return ok(await loadProfile(owner.data));
  },

  /** Tautan singkat profil hanya bisa diganti sekali. */
  async setSlug(actor: BackstageActor, slug: string): Promise<Result<OrganizerProfile>> {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    const res = await sql.begin(async (tx) => {
      const [o] = await tx<{ slug: string | null; slug_changed_at: Date | null }[]>`
        SELECT slug, slug_changed_at FROM organizers WHERE id = ${owner.data} FOR UPDATE
      `;
      if (o.slug_changed_at) return fail(409, "the profile short link can only be changed once", "SLUG_LOCKED");
      if (o.slug === slug) return ok(null);
      const [taken] = await tx`SELECT 1 FROM organizers WHERE slug = ${slug} AND id <> ${owner.data}`;
      if (taken) return fail(409, "slug: this short link is already used", "SLUG_TAKEN", { field: "slug" });
      await tx`UPDATE organizers SET slug = ${slug}, slug_changed_at = now(), updated_at = now() WHERE id = ${owner.data}`;
      return ok(null);
    }).catch((e: { code?: string }) => {
      // balapan dua EO dengan slug sama -> unique index
      if (e?.code === "23505") return fail(409, "slug: this short link is already used", "SLUG_TAKEN", { field: "slug" });
      throw e;
    });
    if (!res.ok) return res;
    return ok(await loadProfile(owner.data));
  },

  /** Tier Saya: statistik tahun kalender berjalan (WIB) + target tier berikutnya. */
  async tier(actor: BackstageActor): Promise<
    Result<{
      tier: TierKey;
      fee_percent: number;
      period: { start: Date; end: Date };
      updated_at: Date;
      stats: { gmv: number; events: number; tickets: number };
      next: null | {
        tier: TierKey;
        targets: TierTargets;
        progress: { gmv: number; events: number; tickets: number };
        overall: number;
        remaining: { gmv: number; events: number; tickets: number };
      };
      tiers: { key: TierKey; fee_percent: number; targets: TierTargets | null }[];
    }>
  > {
    const owner = organizerOnly(actor);
    if (!owner.ok) return owner;
    const [p] = await sql<{ start: Date; end: Date; now: Date }[]>`
      SELECT date_trunc('year', now() AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta' AS start,
             (date_trunc('year', now() AT TIME ZONE 'Asia/Jakarta') + interval '1 year') AT TIME ZONE 'Asia/Jakarta' AS end,
             now() AS now
    `;
    // GMV & tiket: order lunas yang dibayar dalam periode; event selesai: tanggal event sudah lewat dalam periode
    const [s] = await sql<{ gmv: string; tickets: string; events: string }[]>`
      SELECT
        COALESCE((SELECT SUM(o.total_price) FROM orders o JOIN events e ON e.id = o.event_id
                  WHERE e.organizer_id = ${owner.data} AND o.status = 'paid' AND o.paid_at >= ${p.start} AND o.paid_at < ${p.end}), 0) AS gmv,
        COALESCE((SELECT SUM(o.quantity) FROM orders o JOIN events e ON e.id = o.event_id
                  WHERE e.organizer_id = ${owner.data} AND o.status = 'paid' AND o.paid_at >= ${p.start} AND o.paid_at < ${p.end}), 0) AS tickets,
        (SELECT COUNT(*) FROM events e
         WHERE e.organizer_id = ${owner.data} AND e.status IN ('published', 'closed') AND e.date >= ${p.start} AND e.date < now()) AS events
    `;
    const stats = { gmv: Number(s.gmv), events: Number(s.events), tickets: Number(s.tickets) };
    const current = tierOf(stats);
    const nextTier = TIERS[TIERS.indexOf(current) + 1];
    const prog = nextTier ? progressTo(stats, nextTier) : null;
    return ok({
      tier: current.key,
      fee_percent: current.fee_percent,
      period: { start: p.start, end: new Date(p.end.getTime() - 1) },
      updated_at: p.now,
      stats,
      next: nextTier && prog ? { tier: nextTier.key, targets: nextTier.targets!, progress: prog.per, overall: prog.overall, remaining: prog.remaining } : null,
      tiers: TIERS.map((t) => ({ key: t.key, fee_percent: t.fee_percent, targets: t.targets })),
    });
  },
};
