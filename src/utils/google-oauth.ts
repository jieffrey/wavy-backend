// Login Google (OAuth 2.0 authorization code, lewat backend). Dipakai app mobile (Expo Go juga bisa, karena
// tidak butuh client ID native) dan bisa dipakai web: klien membuka GET /auth/google/start?redirect=<url klien>,
// Google mengembalikan ke /auth/google/callback, backend menukar code -> id_token, lalu mengarahkan kembali ke
// <url klien>?token=...  Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, API_PUBLIC_URL (URL publik backend ini).

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export type GoogleProfile = { email: string; name: string | null; picture: string | null };

export function googleConfigured() {
  return !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;
}

/** URL callback yang didaftarkan di Google Cloud Console (Authorized redirect URIs). */
export function googleCallbackUrl(requestUrl: string) {
  const base = (process.env.API_PUBLIC_URL || new URL(requestUrl).origin).replace(/\/+$/, "");
  return `${base}/api/v1/auth/google/callback`;
}

export function googleAuthUrl(state: string, callbackUrl: string) {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: callbackUrl,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return `${AUTH_URL}?${q}`;
}

/**
 * Tukar authorization code dengan token di endpoint Google (koneksi TLS langsung ke Google, jadi id_token di
 * jawabannya bisa dipercaya tanpa verifikasi tanda tangan), lalu cek penerbit, audiens, masa berlaku, email terverifikasi.
 */
export async function exchangeGoogleCode(code: string, callbackUrl: string): Promise<GoogleProfile | null> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: callbackUrl,
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { id_token?: string };
  const part = body.id_token?.split(".")[1];
  if (!part) return null;
  const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
    iss?: string;
    aud?: string;
    exp?: number;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
    picture?: string;
  };
  const issOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!issOk || claims.aud !== process.env.GOOGLE_CLIENT_ID || !claims.exp || claims.exp * 1000 < Date.now()) return null;
  if (!claims.email || !verified) return null;
  return { email: claims.email.toLowerCase(), name: claims.name?.trim() || null, picture: claims.picture || null };
}

/**
 * Tujuan kembali setelah login Google: hanya deep link app (wavy://, exp:// Expo Go) atau halaman web Wavy
 * (WEB_URL). Mencegah token dikirim ke situs lain lewat parameter redirect.
 */
export function allowedRedirect(raw: string | undefined): string | null {
  if (!raw || raw.length > 500) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === "wavy:" || url.protocol === "exp:" || url.protocol === "exps:") return raw;
  const web = process.env.WEB_URL ? new URL(process.env.WEB_URL).origin : null;
  return web && url.origin === web ? raw : null;
}
