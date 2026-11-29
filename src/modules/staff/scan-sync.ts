import { sql } from "../../db/client";

// Sinkron hasil scan offline (PLAN-v3 §7.1 langkah 4 + §7.3). Dipakai POST /staff/sync.
//
// Per item, dalam transaksi sendiri dengan lock baris tiket:
//   1. client_scan_id sudah pernah diterima (tickets.scan_client_id / scan_conflicts) -> hasil lama (idempoten)
//   2. staff dinonaktifkan sebelum waktu scan            -> ditolak, reason staff_inactive
//   3. staff tidak bertugas di event itu pada waktu scan  -> ditolak, reason not_assigned
//   4. tiket tidak ada (refund / dihapus)                 -> ditolak, reason revoked
//   5. tiket milik event lain                             -> ditolak, reason wrong_event
//   6. tiket belum discan                                 -> diterima (pemenang)
//   7. sudah discan & scan ini LEBIH AWAL                 -> diterima (first-scan-wins); pemenang lama -> lost_first_scan
//   8. sudah discan & scan ini lebih akhir / sama         -> ditolak, reason already_scanned
// Yang ditolak dicatat di scan_conflicts (tampil di Validasi EO/admin).

export type SyncScan = { client_scan_id: string; ticket_code: string; event_id: number; scanned_at: string };
export type ConflictReason = "already_scanned" | "lost_first_scan" | "revoked" | "not_assigned" | "staff_inactive" | "wrong_event";
export type SyncResult =
  | { client_scan_id: string; status: "accepted"; ticket_id: number; scanned_at: Date }
  | { client_scan_id: string; status: "rejected"; reason: ConflictReason | "unknown_event"; first_scanned_at?: Date | null };

export type SyncStaff = { id: number; organizerId: number; deactivatedAt: Date | null };

// Toleransi jam HP terhadap waktu penugasan (offset sudah dikoreksi di klien)
const ASSIGN_TOLERANCE_MS = 5 * 60 * 1000;

type TicketLock = {
  id: number;
  event_id: number;
  is_scanned: boolean;
  scanned_at: Date | null;
  scanned_by_admin: number | null;
  scanned_by_organizer: number | null;
  scanned_by_staff: number | null;
  scanned_device: string;
  scan_client_id: string | null;
};

export async function syncScans(staff: SyncStaff, deviceId: string, scans: SyncScan[]): Promise<SyncResult[]> {
  // event yang tidak ada / bukan milik EO staff: tidak bisa dicatat (FK), cukup dijawab
  const eventIds = [...new Set(scans.map((s) => s.event_id))];
  const known = new Set(
    (
      await sql<{ id: number }[]>`SELECT id FROM events WHERE id IN ${sql(eventIds.length ? eventIds : [0])} AND organizer_id = ${staff.organizerId}`
    ).map((e) => e.id)
  );
  const out: SyncResult[] = [];
  for (const scan of scans) {
    if (!known.has(scan.event_id)) {
      out.push({ client_scan_id: scan.client_scan_id, status: "rejected", reason: "unknown_event" });
      continue;
    }
    out.push(await syncOne(staff, deviceId, scan));
  }
  return out;
}

async function syncOne(staff: SyncStaff, deviceId: string, scan: SyncScan): Promise<SyncResult> {
  const id = scan.client_scan_id;
  // waktu dari masa depan (jam HP salah walau sudah dikoreksi) dibatasi ke sekarang
  const scannedAt = new Date(Math.min(new Date(scan.scanned_at).getTime(), Date.now()));

  return sql.begin(async (tx): Promise<SyncResult> => {
    // 1. idempoten
    const [prevWin] = await tx<{ id: number; scanned_at: Date }[]>`SELECT id, scanned_at FROM tickets WHERE scan_client_id = ${id}`;
    if (prevWin) return { client_scan_id: id, status: "accepted", ticket_id: prevWin.id, scanned_at: prevWin.scanned_at };
    const [prevLose] = await tx<{ reason: ConflictReason }[]>`SELECT reason FROM scan_conflicts WHERE client_scan_id = ${id}`;
    if (prevLose) return { client_scan_id: id, status: "rejected", reason: prevLose.reason };

    const ticket = (
      await tx<TicketLock[]>`
        SELECT t.id, o.event_id, t.is_scanned, t.scanned_at, t.scanned_by_admin, t.scanned_by_organizer, t.scanned_by_staff,
               t.scanned_device, t.scan_client_id
        FROM tickets t JOIN orders o ON o.id = t.order_id
        WHERE t.code = ${scan.ticket_code}
        FOR UPDATE OF t
      `
    )[0];

    const reject = async (reason: ConflictReason, ticketId: number | null = ticket?.id ?? null): Promise<SyncResult> => {
      await tx`
        INSERT INTO scan_conflicts (ticket_id, ticket_code, event_id, scanned_by_staff, client_scan_id, device_id, scanned_at, reason)
        VALUES (${ticketId}, ${scan.ticket_code.slice(0, 64)}, ${scan.event_id}, ${staff.id}, ${id}, ${deviceId}, ${scannedAt}, ${reason})
      `;
      return { client_scan_id: id, status: "rejected", reason, first_scanned_at: ticket?.scanned_at ?? null };
    };

    // 2. staff nonaktif: scan sesudah penonaktifan ditolak
    if (staff.deactivatedAt && scannedAt >= staff.deactivatedAt) return reject("staff_inactive");
    // 3. penugasan berlaku pada waktu scan
    const [assigned] = await tx`
      SELECT 1 FROM event_staff
      WHERE event_id = ${scan.event_id} AND staff_id = ${staff.id}
        AND assigned_at - make_interval(secs => ${ASSIGN_TOLERANCE_MS / 1000}) <= ${scannedAt}
        AND (revoked_at IS NULL OR ${scannedAt} < revoked_at)
      LIMIT 1
    `;
    if (!assigned) return reject("not_assigned");
    // 4-5. tiket
    if (!ticket) return reject("revoked", null);
    if (ticket.event_id !== scan.event_id) return reject("wrong_event");

    const win = async (): Promise<SyncResult> => {
      await tx`
        UPDATE tickets SET is_scanned = true, scanned_at = ${scannedAt}, scanned_by_staff = ${staff.id},
          scanned_by_admin = NULL, scanned_by_organizer = NULL, scanned_device = ${deviceId}, scan_client_id = ${id}
        WHERE id = ${ticket.id}
      `;
      return { client_scan_id: id, status: "accepted", ticket_id: ticket.id, scanned_at: scannedAt };
    };

    // 6. belum discan
    if (!ticket.is_scanned) return win();
    // 7. first-scan-wins
    if (ticket.scanned_at && scannedAt < ticket.scanned_at) {
      await tx`
        INSERT INTO scan_conflicts (ticket_id, ticket_code, event_id, scanned_by_admin, scanned_by_organizer, scanned_by_staff,
                                    client_scan_id, device_id, scanned_at, reason)
        VALUES (${ticket.id}, ${scan.ticket_code}, ${scan.event_id}, ${ticket.scanned_by_admin}, ${ticket.scanned_by_organizer},
                ${ticket.scanned_by_staff}, ${ticket.scan_client_id}, ${ticket.scanned_device}, ${ticket.scanned_at}, 'lost_first_scan')
      `;
      return win();
    }
    // 8. scan kedua
    return reject("already_scanned");
  });
}
