import ExcelJS from "exceljs";
import type { BackstageActor } from "../../middleware/auth.middleware";
import { ok, type Result } from "../../types/result";
import { sql } from "../../db/client";
import { expireAll } from "../../utils/order-expiry";
import { backofficeService, selectOrders } from "./backoffice.service";

// Rekap data (PLAN-v3 §3.2): export order per event atau semua (sesuai scope EO/admin) ke CSV atau XLSX.
// Tidak memuat NIK & tanggal lahir. Sel teks yang diawali = + - @ diberi apostrof (formula injection).

export type ExportFormat = "csv" | "xlsx";

const HEADERS = [
  "ID order",
  "Dibuat",
  "Event",
  "EO",
  "Kategori",
  "Jumlah tiket",
  "Total (IDR)",
  "Status",
  "Dibayar",
  "Nama pemesan",
  "Email pemesan",
  "Telepon",
  "Metode bayar",
  "Diverifikasi oleh",
] as const;

const STATUS_LABEL: Record<string, string> = {
  pending_payment: "Menunggu pembayaran",
  paid: "Lunas",
  expired: "Kedaluwarsa",
  rejected: "Ditolak",
  refunded: "Refund",
  cancelled: "Dibatalkan",
};

const wib = (d: Date | null) =>
  d ? new Date(new Date(d).getTime() + 7 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") : "";

export const safeCell = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

type Row = (string | number)[];

async function rows(actor: BackstageActor, f: { eventId?: number; organizerId?: number; status?: string }): Promise<Result<Row[]>> {
  if (f.eventId !== undefined) {
    const access = await backofficeService.listCategories(actor, f.eventId); // cek kepemilikan event
    if (!access.ok) return access;
  }
  await expireAll(sql);
  const orders = await selectOrders(actor, f);
  return ok(
    orders.map((o) => [
      o.id,
      wib(o.created_at),
      safeCell(o.event_title),
      safeCell(o.organizer_name),
      safeCell(o.category_name ?? ""),
      o.quantity,
      Number(o.total_price),
      STATUS_LABEL[o.status] ?? o.status,
      wib(o.paid_at),
      safeCell((o as { full_name?: string }).full_name || o.customer_name || ""),
      safeCell((o as { email?: string }).email || o.customer_email || ""),
      safeCell((o as { phone?: string }).phone ?? ""),
      safeCell((o as { payment_type?: string | null }).payment_type ?? ""),
      safeCell(o.verified_by_name ?? ""),
    ])
  );
}

const csvCell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;

export const exportService = {
  async orders(
    actor: BackstageActor,
    format: ExportFormat,
    f: { eventId?: number; organizerId?: number; status?: string }
  ): Promise<Result<{ body: Uint8Array | string; contentType: string; filename: string }>> {
    const data = await rows(actor, f);
    if (!data.ok) return data;
    const stamp = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
    const base = `wavy-orders-${f.eventId !== undefined ? `event-${f.eventId}` : "semua"}-${stamp}`;

    if (format === "csv") {
      // BOM supaya Excel membaca UTF-8; CRLF sesuai RFC 4180
      const body = "﻿" + [HEADERS as readonly (string | number)[], ...data.data].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
      return ok({ body, contentType: "text/csv; charset=utf-8", filename: `${base}.csv` });
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = "Wavy";
    const ws = wb.addWorksheet("Order");
    ws.addRow([...HEADERS]).font = { bold: true };
    for (const r of data.data) ws.addRow(r);
    ws.getColumn(7).numFmt = "#,##0";
    ws.columns.forEach((col, i) => {
      col.width = Math.min(40, Math.max(HEADERS[i].length + 2, 12));
    });
    ws.views = [{ state: "frozen", ySplit: 1 }];
    const buf = await wb.xlsx.writeBuffer();
    return ok({
      body: new Uint8Array(buf as ArrayBuffer),
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      filename: `${base}.xlsx`,
    });
  },
};
