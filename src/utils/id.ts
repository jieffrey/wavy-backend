// Id dari path (/concerts/:id dll.): hanya bilangan bulat positif desimal tanpa tanda, nol depan, atau pecahan,
// dan masih aman di JS (<= Number.MAX_SAFE_INTEGER). Selain itu null -> pemanggil membalas 404, bukan 500 dari Postgres.
export function parsePositiveId(raw: string | undefined): number | null {
  if (!raw || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}
