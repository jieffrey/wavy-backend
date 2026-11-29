import type { Sql, TransactionSql } from "postgres";

type Db = Sql<any> | TransactionSql<any>;

// EO bawaan "Wavy Official" (dibuat migration 002): pemilik event & artis buatan admin.
export async function officialOrganizerId(db: Db): Promise<number> {
  const [row] = await db<{ id: number }[]>`SELECT id FROM organizers WHERE is_official`;
  if (!row) throw new Error("organizer Wavy Official tidak ada (migration 002 belum jalan?)");
  return row.id;
}
