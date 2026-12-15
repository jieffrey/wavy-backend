import { sql } from "../db/client";

// Profil lengkap (migration 025): sudah lewat POST /me/complete-profile (atau akun lama yang datanya lengkap)
// DAN data wajibnya masih ada. Dihitung di server dari kolom asli, bukan dari flag klien.
export const profileCompleteSql = (table = "customers") => sql`(
  ${sql(table)}.profile_completed_at IS NOT NULL
  AND btrim(COALESCE(${sql(table)}.first_name, '')) <> ''
  AND ${sql(table)}.birth_date IS NOT NULL
  AND btrim(${sql(table)}.phone) <> ''
)`;
