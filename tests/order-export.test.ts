import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import server from "../src/index";
import { signBackstage } from "../src/middleware/auth.middleware";
import { createAdmin, createCustomer, createEventWithCategory, insertPendingOrder, sql } from "./helpers";

// Rekap data: export order CSV/XLSX per event & semua, dibatasi scope EO.

const raw = (path: string, token: string) =>
  server.fetch(new Request(`http://wavy.test/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }));

async function eoEvent() {
  const [o] = await sql<{ id: number }[]>`
    INSERT INTO organizers (name, email, password, status, email_verified_at)
    VALUES ('EO Export', ${`eo-${Date.now()}-${Math.random()}@t.id`}, 'x', 'active', now()) RETURNING id
  `;
  const ev = await createEventWithCategory();
  const [a] = await sql<{ id: number }[]>`INSERT INTO artists (organizer_id, name) VALUES (${o.id}, 'A') RETURNING id`;
  await sql`UPDATE events SET organizer_id = ${o.id}, artist_id = ${a.id} WHERE id = ${ev.eventId}`;
  return { ...ev, eoToken: signBackstage("organizer", o.id) };
}

describe("GET /backstage/orders/export", () => {
  test("CSV ber-BOM, kolom tetap, formula injection di-escape, tanpa NIK", async () => {
    const ev = await eoEvent();
    const customer = await createCustomer();
    const id = await insertPendingOrder(customer.id, ev.eventId, ev.categoryId, 2, 10);
    await sql`UPDATE orders SET full_name = '=HYPERLINK("x")', id_number = '3201999988887777' WHERE id = ${id}`;
    const res = await raw(`/backstage/orders/export?format=csv&event_id=${ev.eventId}`, ev.eoToken);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain(`wavy-orders-event-${ev.eventId}-`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes).replace(/^﻿/, "");
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toStartWith('"ID order","Dibuat","Event"');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines[1]).toContain('"Menunggu pembayaran"');
    expect(text).not.toContain("3201999988887777");
  });

  test("XLSX terbaca; EO lain 403; semua event milik EO saja", async () => {
    const a = await eoEvent();
    const b = await eoEvent();
    const customer = await createCustomer();
    await insertPendingOrder(customer.id, a.eventId, a.categoryId, 1, 10);
    await insertPendingOrder(customer.id, b.eventId, b.categoryId, 1, 10);

    const res = await raw("/backstage/orders/export?format=xlsx", a.eoToken);
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    const ws = wb.getWorksheet("Order")!;
    expect(ws.getRow(1).getCell(1).value).toBe("ID order");
    expect(ws.rowCount).toBe(2); // header + order EO a saja

    expect((await raw(`/backstage/orders/export?format=csv&event_id=${a.eventId}`, b.eoToken)).status).toBe(403);
    expect((await raw("/backstage/orders/export?format=pdf", a.eoToken)).status).toBe(400);

    const admin = await createAdmin();
    const all = await raw("/backstage/orders/export?format=csv", admin.token);
    const lines = (await all.text()).trim().split("\r\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });
});
