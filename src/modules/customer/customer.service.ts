import { sql } from "../../db/client";
import { ok, fail, type Result } from "../../types/result";
import type { z } from "zod";
import type { completeProfileSchema, createOrderSchema, preferencesSchema, profileSchema } from "./customer.schema";
import { expireByCategory, expireByCustomer, expireOrder } from "../../utils/order-expiry";
import { midtrans, midtransConfig, MidtransError } from "../payment/midtrans.client";
import { applyMidtransStatus, isSettled } from "../payment/payment.service";
import { remainingQuotaSql } from "../../utils/quota";
import { categoryStatus, salesError, salesStatus, type CategoryWindow, type SalesWindow } from "../../utils/sales-status";
import { maskNik, PRIVACY_VERSION, TERMS_VERSION, withMaskedNik } from "../../utils/buyer-data";
import { queueOrderWhatsApp, whatsappService } from "../notification/whatsapp.service";
import { queueOrderEmail } from "../notification/email.service";
import { effectiveWaOrders, effectiveWaReminders } from "../../utils/notify-prefs";
import { attachHolds, claimHeldSeats, releaseOrderSeats, rollbackOnFail } from "../venue/seat.service";
import { orderFees } from "../../utils/order-fees";
import { profileCompleteSql } from "../../utils/profile-completion";

type CategoryRow = CategoryWindow & {
  id: number;
  event_id: number;
  name: string;
  price: string;
  quota: number;
  sold: number;
  selection_mode: "section" | "seat";
};
type OrderRow = {
  id: number;
  customer_id: number;
  event_id: number;
  ticket_category_id: number;
  quantity: number;
  total_price: string;
  status: string;
  expires_at: Date;
  created_at: Date;
  full_name?: string;
  email?: string;
  phone?: string;
  id_number?: string;
  birth_date?: Date | string | null;
  gender?: string | null;
  wa_consent?: string | null;
  platform_fee?: string;
  protection_fee?: string;
  protection_package?: string | null;
  payment_channel?: string | null;
};
// order + info tampilan (judul event, kategori, poster) untuk riwayat & detail customer
type OrderViewRow = OrderRow & {
  event_title: string | null;
  category_name: string | null;
  poster_url: string | null;
  banner_url: string | null;
  event_date: Date | null;
  venue: string | null;
  refunds: CustomerRefund[];
};
/** Yang boleh dilihat customer dari payment_refunds (tanpa internal_note). */
export type CustomerRefund = {
  id: number;
  reason: "quota" | "seats" | "cancelled" | "rejected" | "duplicate" | "after_refund";
  amount: number;
  created_at: string;
  handled_at: string | null;
  customer_message: string;
};
type OrderInput = z.output<typeof createOrderSchema>;
type ProfileInput = z.output<typeof profileSchema>;
type CompleteProfileInput = z.output<typeof completeProfileSchema>;
type PreferencesInput = z.output<typeof preferencesSchema>;
/** Halaman Pengaturan (migration 014; default WA mengikuti persetujuan checkout, migration 016). */
export type Preferences = {
  notify_wa_orders: boolean;
  notify_wa_reminders: boolean;
  notify_email_orders: boolean;
  notify_email_reminders: boolean;
  theme: "light" | "dark" | "system";
  locale: "id" | "en" | null;
  sidebar: "panel" | "rail";
};
// WA: nilai efektif (utils/notify-prefs.ts) — belum pernah diubah = ikut wa_consent di checkout
const preferenceColumns = () => sql`
  ${effectiveWaOrders("customers")} AS notify_wa_orders, ${effectiveWaReminders("customers")} AS notify_wa_reminders,
  notify_email_orders, notify_email_reminders,
  pref_theme AS theme, pref_locale AS locale, pref_sidebar AS sidebar
`;
type ProfileRow = {
  id: number;
  email: string;
  name: string | null;
  phone: string;
  first_name: string | null;
  last_name: string | null;
  /** YYYY-MM-DD (to_char), bukan Date, supaya tidak bergeser zona waktu */
  birth_date: string | null;
  gender: "L" | "P" | null;
  avatar_url: string | null;
  /** migration 025: Lengkapi Profil sudah selesai & data wajibnya masih ada (dihitung server) */
  profile_complete: boolean;
  /** persetujuan opsional info event & promo */
  marketing_opt_in: boolean;
  /** NIK utuh; tidak pernah dikirim (profileOf menggantinya dengan versi tersamar) */
  id_number: string;
};
type Profile = Omit<ProfileRow, "id_number"> & { id_number_masked: string; needs_name: boolean };

const profileOf = ({ id_number, ...c }: ProfileRow): Profile => ({
  ...c,
  id_number_masked: maskNik(id_number),
  needs_name: !c.name?.trim(),
});
// Tanggal lahir & jenis kelamin yang belum diisi di profil diambil dari pesanan terakhir akun ini
// (form checkout menanyakan keduanya), supaya form Informasi Personal langsung terisi.
// Nilai profil tetap diutamakan; fallback baru tersimpan ke profil saat pengguna menekan Simpan.
const profileColumns = () => sql`
  id, email, name, phone, first_name, last_name,
  to_char(
    COALESCE(
      birth_date,
      (SELECT o.birth_date FROM orders o
       WHERE o.customer_id = customers.id AND o.birth_date BETWEEN DATE '1900-01-01' AND CURRENT_DATE
       ORDER BY o.created_at DESC LIMIT 1)
    ),
    'YYYY-MM-DD'
  ) AS birth_date,
  COALESCE(
    gender,
    (SELECT o.gender FROM orders o
     WHERE o.customer_id = customers.id AND o.gender IN ('L', 'P')
     ORDER BY o.created_at DESC LIMIT 1)
  ) AS gender,
  avatar_url, id_number, marketing_opt_in, ${profileCompleteSql()} AS profile_complete
`;

// nama lengkap -> depan (kata pertama) + belakang (sisanya); sama dengan backfill di migration 003
const splitName = (full: string) => {
  const [first, ...rest] = full.trim().split(/\s+/);
  return { first: first ?? "", last: rest.join(" ") || null };
};
type EventSalesRow = SalesWindow & { now: Date; organizer_status: string; terms_hash: string };
type HolderRow = {
  position: number;
  full_name: string;
  id_number: string;
  /** kategori seat: kursi pemegang ini */
  seat_section?: string | null;
  seat_row?: number | null;
  seat_number?: number | null;
};
type CheckoutProfile = {
  name: string;
  email: string;
  phone: string;
  id_number: string;
  birth_date: string | null;
  /** "" = belum diisi (kolom customers.gender NULL) — kontrak API checkout tetap string */
  gender: string;
};

// LEFT JOIN: order lama tetap tampil walau event/kategorinya sudah tidak ada.
// refunds: pembayaran yang perlu dikembalikan (migration 011) — internal_note TIDAK PERNAH ikut ke customer.
const orderViewColumns = () => sql`
  o.*, (o.total_price + o.platform_fee + o.protection_fee) AS grand_total, e.title AS event_title, tc.name AS category_name, e.poster_url, e.banner_url, e.date AS event_date, e.venue,
  COALESCE((
    SELECT json_agg(json_build_object(
             'id', r.id, 'reason', r.reason, 'amount', r.amount, 'created_at', r.created_at,
             'handled_at', r.handled_at, 'customer_message', r.customer_message) ORDER BY r.id)
    FROM payment_refunds r WHERE r.order_id = o.id
  ), '[]'::json) AS refunds
`;
const orderViewFrom = () => sql`
  FROM orders o
  LEFT JOIN events e ON e.id = o.event_id
  LEFT JOIN ticket_categories tc ON tc.id = o.ticket_category_id
`;

export const customerService = {
  // PRD §4.1–4.4: cek status penjualan (utils/sales-status.ts) + reservasi kuota dalam satu transaksi.
  // Baris kategori di-lock (FOR UPDATE) sehingga order bersamaan untuk kategori yang
  // sama antre; order berikutnya baru menghitung kuota setelah order sebelumnya commit.
  async createOrder(customerId: number, input: OrderInput): Promise<Result<OrderRow>> {
    const result = await this.reserveOrder(customerId, input);
    // WA instruksi bayar + batas waktu (bila customer memilih Ya); tidak menunda respons & tidak bisa menggagalkan order
    if (result.ok) {
      queueOrderWhatsApp(result.data.id, "order_created");
      queueOrderEmail(result.data.id, { template: "order_created" });
    }
    return result;
  },

  async reserveOrder(customerId: number, input: OrderInput): Promise<Result<OrderRow>> {
    return rollbackOnFail(() => sql.begin(async (tx): Promise<Result<OrderRow>> => {
      const [event] = await tx<EventSalesRow[]>`
        SELECT e.status, e.sales_start_at, e.sales_end_at, now() AS now, o.status AS organizer_status,
               left(md5(e.terms::text), 12) AS terms_hash
        FROM events e JOIN organizers o ON o.id = e.organizer_id
        WHERE e.id = ${input.event_id}
      `;
      if (!event) return fail(404, "event not found");
      // EO suspended: event disembunyikan & order baru ditolak; tiket yang sudah terbit tetap berlaku (keputusan §11 D)
      if (event.organizer_status !== "active")
        return fail(409, "ticket sales for this event are suspended", "ORGANIZER_SUSPENDED");
      // tahap 1: tenggat & status event (kuota dicek per kategori di bawah, setelah lock)
      const status = salesStatus(event, 1, event.now);
      if (status !== "open") {
        const { message, code } = salesError(event, status);
        return fail(409, message, code);
      }

      const [cat] = await tx<CategoryRow[]>`
        SELECT * FROM ticket_categories WHERE id = ${input.ticket_category_id} FOR UPDATE
      `;
      if (!cat) return fail(404, "ticket category not found");
      if (cat.event_id !== input.event_id) return fail(400, "ticket category does not belong to event");
      if (!cat.is_active) return fail(409, "this ticket category is not available", "CATEGORY_INACTIVE");

      await expireByCategory(tx, cat.id);
      const [{ remaining }] = await tx<{ remaining: number }[]>`
        SELECT ${remainingQuotaSql(tx)} AS remaining FROM ticket_categories tc WHERE tc.id = ${cat.id}
      `;
      // tahap 2: periode kategori (irisan dengan tenggat event) dan sisa kuota kategori
      const catStatus = categoryStatus(event, cat, remaining, event.now);
      if (catStatus === "sold_out") return fail(409, "tickets in this category are sold out", "QUOTA_EXCEEDED");
      if (catStatus !== "open")
        return fail(409, "this ticket category is not on sale right now", "CATEGORY_NOT_ON_SALE", {
          sales_status: catStatus,
          sales_start_at: cat.sales_start_at,
          sales_end_at: cat.sales_end_at,
        });
      if (input.quantity > remaining)
        return fail(409, `not enough tickets available (remaining ${remaining})`, "QUOTA_EXCEEDED");

      // kategori seat: kursi wajib = kursi yang sedang ditahan customer; order berlaku selama hold-nya
      let seatIds: number[] = [];
      let holdExpires: Date | null = null;
      if (cat.selection_mode === "seat") {
        if (!input.seats?.length)
          return fail(400, "seats: choose your seats on the venue map first", "SEATS_REQUIRED", { field: "seats" });
        const claimed = await claimHeldSeats(tx, customerId, input.event_id, cat.id, input.seats);
        if (!claimed.ok) return claimed;
        seatIds = claimed.data.seatIds;
        holdExpires = claimed.data.expiresAt;
      } else if (input.seats?.length) {
        return fail(400, "seats: this ticket category is not sold per seat", "NOT_SEAT_CATEGORY", { field: "seats" });
      }

      const total_price = Number(cat.price) * input.quantity;
      // biaya platform + proteksi dihitung di server (klien hanya menampilkan pratinjau dengan konfigurasi yang sama)
      const protectionPackage = input.protection_package ?? (input.protection ? "pasti" : null);
      const fees = orderFees(total_price, input.quantity, protectionPackage);
      // paket hanya dicatat bila benar-benar ditagih (proteksi dimatikan lewat konfigurasi = tanpa paket)
      const savedPackage = fees.protection_fee > 0 ? protectionPackage : null;
      // data pemesan sudah divalidasi & dinormalisasi (createOrderSchema): phone = 628xxxxxxxxx, NIK 16 digit
      const [order] = await tx<OrderRow[]>`
        INSERT INTO orders (customer_id, event_id, ticket_category_id, quantity, total_price, status, expires_at, created_at,
                            full_name, email, phone, id_number, birth_date, gender, wa_consent,
                            platform_fee, protection_fee, protection_package, payment_channel)
        VALUES (${customerId}, ${input.event_id}, ${cat.id}, ${input.quantity}, ${total_price}, 'pending_payment',
                LEAST(now() + interval '15 minutes', COALESCE(${holdExpires}::timestamptz, 'infinity')), now(),
                ${input.full_name}, ${input.email}, ${input.phone}, ${input.id_number},
                ${input.birth_date}, ${input.gender}, ${input.wa_consent},
                ${fees.platform_fee}, ${fees.protection_fee}, ${savedPackage}, ${input.payment_channel ?? null})
        RETURNING *
      `;
      for (const [i, h] of input.holders.entries()) {
        await tx`INSERT INTO order_holders (order_id, position, full_name, id_number, seat_id)
                 VALUES (${order.id}, ${i + 1}, ${h.full_name}, ${h.id_number}, ${seatIds[i] ?? null})`;
      }
      if (seatIds.length) await attachHolds(tx, order.id, seatIds);
      // persetujuan checkout sebagai record; WhatsApp hanya bila customer memilih Ya
      await tx`INSERT INTO order_consents (order_id, customer_id, consent_type, version, event_terms_hash)
               VALUES (${order.id}, ${customerId}, 'terms', ${TERMS_VERSION}, ${event.terms_hash}),
                      (${order.id}, ${customerId}, 'data_processing', ${PRIVACY_VERSION}, NULL)`;
      if (input.wa_consent === "Ya")
        await tx`INSERT INTO order_consents (order_id, customer_id, consent_type, version)
                 VALUES (${order.id}, ${customerId}, 'whatsapp', ${PRIVACY_VERSION})`;
      if (input.save_to_profile) {
        // nama depan/belakang ikut nama lengkap (aturan yang sama dengan updateProfile & migration 003)
        const name = input.full_name.slice(0, 80);
        const { first, last } = splitName(name);
        await tx`UPDATE customers SET name = ${name}, first_name = ${first}, last_name = ${last}, phone = ${input.phone},
                                      id_number = ${input.id_number}, birth_date = ${input.birth_date}, gender = ${input.gender}
                 WHERE id = ${customerId}`;
      }
      return ok({
        ...withMaskedNik(order),
        grand_total: fees.grand_total,
        holders: input.holders.map((h, i) => ({
          position: i + 1,
          full_name: h.full_name,
          id_number: maskNik(h.id_number),
          ...(input.seats?.[i] ? { seat: input.seats[i] } : {}),
        })),
      });
    }));
  },

  // Customer membatalkan order pending miliknya: status -> cancelled, kuota langsung lepas
  // (kuota terpakai hanya menghitung pending_payment, utils/quota.ts).
  async cancelOrder(customerId: number, id: number): Promise<Result<OrderViewRow>> {
    await expireOrder(sql, id);
    const [current] = await sql<{ status: string; payment_ref: string | null }[]>`
      SELECT status, payment_ref FROM orders WHERE id = ${id} AND customer_id = ${customerId}
    `;
    if (!current) return fail(404, "order not found");
    if (current.status === "expired") return fail(409, "order has expired", "ORDER_EXPIRED");
    if (current.status !== "pending_payment") return fail(409, "order is not pending payment", "ORDER_NOT_PENDING");

    // Sudah pernah membuka Midtrans: pastikan belum lunas, lalu tutup transaksinya supaya tidak bisa
    // dibayar setelah order batal. Gagal menghubungi Midtrans = batal ditolak (lebih aman daripada uang
    // masuk ke order yang sudah batal).
    if (current.payment_ref && midtransConfig().configured) {
      try {
        const st = await midtrans.getStatus(current.payment_ref);
        if (st && isSettled(st)) {
          await applyMidtransStatus(st);
          return fail(409, "order has already been paid", "ORDER_NOT_PENDING");
        }
        if (st && st.transaction_status === "pending") await midtrans.expireTransaction(current.payment_ref);
      } catch (err) {
        if (err instanceof MidtransError) return fail(502, err.message, "PAYMENT_GATEWAY_ERROR");
        throw err;
      }
    }

    const result = await sql.begin(async (tx): Promise<Result<null>> => {
      // urutan lock sama dengan verifikasi admin & webhook: order dulu, lalu kategori
      const [order] = await tx<{ status: string; ticket_category_id: number }[]>`
        SELECT status, ticket_category_id FROM orders WHERE id = ${id} AND customer_id = ${customerId} FOR UPDATE
      `;
      if (!order) return fail(404, "order not found");
      await expireOrder(tx, id);
      const [again] = await tx<{ status: string }[]>`SELECT status FROM orders WHERE id = ${id}`;
      if (again.status === "expired") return fail(409, "order has expired", "ORDER_EXPIRED");
      if (again.status !== "pending_payment") return fail(409, "order is not pending payment", "ORDER_NOT_PENDING");
      await tx`SELECT id FROM ticket_categories WHERE id = ${order.ticket_category_id} FOR UPDATE`;
      await tx`UPDATE orders SET status = 'cancelled' WHERE id = ${id}`;
      await releaseOrderSeats(tx, id);
      return ok(null);
    });
    if (!result.ok) return result;
    return this.getOrder(customerId, id);
  },

  async getOrder(customerId: number, id: number): Promise<Result<OrderViewRow & { holders: HolderRow[] }>> {
    await expireOrder(sql, id);
    const [order] = await sql<OrderViewRow[]>`
      SELECT ${orderViewColumns()} ${orderViewFrom()}
      WHERE o.id = ${id} AND o.customer_id = ${customerId}
    `;
    if (!order) return fail(404, "order not found");
    const holders = await sql<HolderRow[]>`
      SELECT oh.position, oh.full_name, oh.id_number,
             s.section_key AS seat_section, s.row_no AS seat_row, s.seat_no AS seat_number
      FROM order_holders oh LEFT JOIN event_seats s ON s.id = oh.seat_id
      WHERE oh.order_id = ${id} ORDER BY oh.position
    `;
    return ok({
      ...withMaskedNik(order),
      holders: holders.map((h) => ({ ...h, id_number: maskNik(h.id_number) })),
      whatsapp_last: await whatsappService.lastForOrder(id),
    });
  },

  async history(customerId: number) {
    await expireByCustomer(sql, customerId);
    const rows = await sql<OrderViewRow[]>`
      SELECT ${orderViewColumns()} ${orderViewFrom()}
      WHERE o.customer_id = ${customerId}
      ORDER BY o.created_at DESC
    `;
    return ok(rows.map(withMaskedNik));
  },

  async profile(customerId: number): Promise<Result<Profile>> {
    const [c] = await sql<ProfileRow[]>`SELECT ${profileColumns()} FROM customers WHERE id = ${customerId}`;
    if (!c) return fail(404, "customer not found");
    return ok(profileOf(c));
  },

  // prefill checkout: data tersimpan lewat "simpan ke profil"; email = email login
  async checkoutProfile(customerId: number): Promise<Result<CheckoutProfile>> {
    // tanggal lahir & jenis kelamin: profil dulu, lalu pesanan terakhir (sama dengan profileColumns)
    const [c] = await sql<CheckoutProfile[]>`
      SELECT COALESCE(name, '') AS name, email, phone, id_number,
             to_char(
               COALESCE(
                 birth_date,
                 (SELECT o.birth_date FROM orders o
                  WHERE o.customer_id = customers.id AND o.birth_date BETWEEN DATE '1900-01-01' AND CURRENT_DATE
                  ORDER BY o.created_at DESC LIMIT 1)
               ),
               'YYYY-MM-DD'
             ) AS birth_date,
             COALESCE(
               gender,
               (SELECT o.gender FROM orders o
                WHERE o.customer_id = customers.id AND o.gender IN ('L', 'P')
                ORDER BY o.created_at DESC LIMIT 1),
               ''
             ) AS gender
      FROM customers WHERE id = ${customerId}
    `;
    if (!c) return fail(404, "customer not found");
    return ok(c);
  },

  async updateProfile(customerId: number, input: ProfileInput): Promise<Result<Profile>> {
    // first_name dikirim (form nama) -> nama lengkap = depan + belakang; hanya name (langkah OTP) -> dipecah;
    // tidak ada keduanya (simpan grup lain di halaman Profil) -> nama tidak berubah
    let names: { name: string; first: string; last: string | null } | null = null;
    if (input.first_name !== undefined) {
      const first = input.first_name;
      const last = input.last_name?.trim() || null;
      names = { name: last ? `${first} ${last}` : first, first, last };
    } else if (input.name !== undefined) {
      const { first, last } = splitName(input.name);
      names = { name: last ? `${first} ${last}` : first, first, last };
    }
    const keep = <T>(v: T | undefined, column: string) => (v === undefined ? sql(column) : v);
    const [c] = await sql<ProfileRow[]>`
      UPDATE customers SET
        name = ${names ? names.name : sql("name")},
        first_name = ${names ? names.first : sql("first_name")},
        last_name = ${names ? names.last : sql("last_name")},
        phone = ${keep(input.phone, "phone")},
        birth_date = ${keep(input.birth_date, "birth_date")},
        gender = ${keep(input.gender, "gender")},
        avatar_url = ${keep(input.avatar_url, "avatar_url")},
        id_number = ${keep(input.id_number, "id_number")}
      WHERE id = ${customerId}
      RETURNING ${profileColumns()}
    `;
    if (!c) return fail(404, "customer not found");
    return ok(profileOf(c));
  },

  // Lengkapi Profil (akun baru, mobile): data wajib + persetujuan dalam satu transaksi. Status lengkap
  // (profile_completed_at) hanya diisi di sini, setelah validasi server; klien tidak bisa mengirimnya.
  async completeProfile(customerId: number, input: CompleteProfileInput): Promise<Result<Profile>> {
    const first = input.first_name;
    const last = input.last_name?.trim() || null;
    const keep = <T>(v: T | undefined, column: string) => (v === undefined ? sql(column) : v);
    const c = await sql.begin(async (tx) => {
      const [row] = await tx<ProfileRow[]>`
        UPDATE customers SET
          name = ${last ? `${first} ${last}` : first},
          first_name = ${first},
          last_name = ${last},
          birth_date = ${input.birth_date},
          phone = ${input.phone},
          gender = ${keep(input.gender, "gender")},
          avatar_url = ${keep(input.avatar_url, "avatar_url")},
          marketing_opt_in = ${input.marketing_opt_in},
          profile_completed_at = COALESCE(profile_completed_at, now())
        WHERE id = ${customerId}
        RETURNING id
      `;
      if (!row) return null;
      await tx`
        INSERT INTO customer_consents (customer_id, consent_type, granted, version) VALUES
          (${customerId}, 'terms', true, ${TERMS_VERSION}),
          (${customerId}, 'data_processing', true, ${PRIVACY_VERSION}),
          (${customerId}, 'marketing', ${input.marketing_opt_in}, null)
      `;
      const [full] = await tx<ProfileRow[]>`SELECT ${profileColumns()} FROM customers WHERE id = ${customerId}`;
      return full;
    });
    if (!c) return fail(404, "customer not found");
    return ok(profileOf(c));
  },

  async preferences(customerId: number): Promise<Result<Preferences>> {
    const [p] = await sql<Preferences[]>`SELECT ${preferenceColumns()} FROM customers WHERE id = ${customerId}`;
    return p ? ok(p) : fail(404, "customer not found");
  },

  async updatePreferences(customerId: number, input: PreferencesInput): Promise<Result<Preferences>> {
    const keep = <T>(v: T | undefined, column: string) => (v === undefined ? sql(column) : v);
    const [p] = await sql<Preferences[]>`
      UPDATE customers SET
        notify_wa_orders = ${keep(input.notify_wa_orders, "notify_wa_orders")},
        notify_wa_reminders = ${keep(input.notify_wa_reminders, "notify_wa_reminders")},
        notify_email_orders = ${keep(input.notify_email_orders, "notify_email_orders")},
        notify_email_reminders = ${keep(input.notify_email_reminders, "notify_email_reminders")},
        pref_theme = ${keep(input.theme, "pref_theme")},
        pref_locale = ${keep(input.locale, "pref_locale")},
        pref_sidebar = ${keep(input.sidebar, "pref_sidebar")}
      WHERE id = ${customerId}
      RETURNING ${preferenceColumns()}
    `;
    return p ? ok(p) : fail(404, "customer not found");
  },

  async level(customerId: number) {
    const [r] = await sql<{ attended: number }[]>`
      SELECT COUNT(DISTINCT event_id)::int AS attended FROM orders
      WHERE customer_id = ${customerId} AND status = 'paid'
    `;
    const attended = r.attended;
    const level = attended >= 10 ? 5 : attended >= 5 ? 4 : attended >= 3 ? 3 : attended >= 1 ? 2 : 1;
    const level_label = ["", "Pengunjung", "Newbie", "Fan", "Super Fan", "Legend"][level];
    return ok({ attended_concerts: attended, level, level_label });
  },
};