// Hasil login Google yang menunggu diambil app lewat GET /auth/google/poll?session=... (cadangan bila browser
// tidak bisa membuka deep link app). Disimpan di memori proses API: berumur 5 menit, sekali ambil.
// Cukup untuk satu instance backend (demo/UKK); multi-instance perlu penyimpanan bersama (DB/Redis).
const TTL_MS = 5 * 60 * 1000;

export type GoogleResult = { access_token: string; profile_complete: boolean } | { error: string };

const pending = new Map<string, { result: GoogleResult; expires: number }>();

/** id sesi dari app: 32-128 karakter acak (huruf, angka, - _). */
export const validSession = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(s);

export function putGoogleResult(session: string, result: GoogleResult) {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  pending.set(session, { result, expires: now + TTL_MS });
}

export function takeGoogleResult(session: string): GoogleResult | null {
  const hit = pending.get(session);
  if (!hit) return null;
  pending.delete(session);
  return hit.expires < Date.now() ? null : hit.result;
}
