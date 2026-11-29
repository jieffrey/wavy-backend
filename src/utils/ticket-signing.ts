import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";

// QR tiket ditandatangani ASIMETRIS (Ed25519, PLAN-v3 §4) supaya HP petugas bisa memverifikasi offline
// hanya dengan public key (GET /tickets/public-key); private key tidak pernah keluar dari backend.
//
// Format isi QR: "WV1.<payload base64url>.<signature base64url>"
//   payload   = JSON { k: kid, t: kode tiket (12 karakter), e: event_id }
//   signature = Ed25519 atas byte UTF-8 dari "WV1.<payload base64url>"
// Tidak ada exp di QR: masa berlaku diatur status tiket & tanggal event (DB / manifest staff),
// karena tanggal event bisa diubah EO setelah tiket terbit.
//
// Env: TICKET_SIGNING_KEY = private key PKCS8 (PEM, atau DER base64), TICKET_SIGNING_KID = id kunci.
//      TICKET_PUBLIC_KEYS_EXTRA (opsional) = "kid1=<raw base64url>,kid2=..." public key lama saat rotasi.
// Buat pasangan kunci: bun scripts/gen-ticket-key.ts

export const QR_PREFIX = "WV1";
export type QrPayload = { k: string; t: string; e: number };

const b64url = (buf: Buffer) => buf.toString("base64url");

let cached: { privateKey: KeyObject; kid: string; source: string } | null = null;

function signingKey() {
  const source = `${process.env.TICKET_SIGNING_KEY ?? ""}|${process.env.TICKET_SIGNING_KID ?? ""}`;
  if (cached && cached.source === source) return cached;
  const raw = process.env.TICKET_SIGNING_KEY?.trim();
  if (!raw) throw new Error("TICKET_SIGNING_KEY belum di-set. Buat dengan: bun scripts/gen-ticket-key.ts");
  const privateKey = raw.startsWith("-----")
    ? createPrivateKey(raw.replace(/\\n/g, "\n"))
    : createPrivateKey({ key: Buffer.from(raw, "base64"), format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("TICKET_SIGNING_KEY harus kunci Ed25519");
  cached = { privateKey, kid: process.env.TICKET_SIGNING_KID?.trim() || "k1", source };
  return cached;
}

const rawPublicKey = (key: KeyObject) => {
  const jwk = createPublicKey(key).export({ format: "jwk" }) as { x: string };
  return jwk.x; // base64url 32 byte
};

const publicKeyFromRaw = (x: string) => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });

// Semua public key yang diterima: kunci aktif + kunci lama dari TICKET_PUBLIC_KEYS_EXTRA.
export function publicKeys(): { kid: string; alg: "Ed25519"; public_key: string }[] {
  const { privateKey, kid } = signingKey();
  const keys = [{ kid, alg: "Ed25519" as const, public_key: rawPublicKey(privateKey) }];
  for (const part of (process.env.TICKET_PUBLIC_KEYS_EXTRA ?? "").split(",")) {
    const [k, x] = part.split("=").map((s) => s?.trim());
    if (k && x && k !== kid) keys.push({ kid: k, alg: "Ed25519", public_key: x });
  }
  return keys;
}

// Kode tiket 12 karakter alfabet Crockford base32 (tanpa I, L, O, U), ±60 bit acak.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newTicketCode() {
  const bytes = randomBytes(12);
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

export function signQr(code: string, eventId: number): string {
  const { privateKey, kid } = signingKey();
  const payload: QrPayload = { k: kid, t: code, e: eventId };
  const head = `${QR_PREFIX}.${b64url(Buffer.from(JSON.stringify(payload)))}`;
  return `${head}.${b64url(sign(null, Buffer.from(head), privateKey))}`;
}

export type QrCheck = { ok: true; payload: QrPayload } | { ok: false; reason: "format" | "unknown_key" | "signature" };

export function verifyQr(token: string): QrCheck {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== QR_PREFIX) return { ok: false, reason: "format" };
  let payload: QrPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "format" };
  }
  if (typeof payload?.k !== "string" || typeof payload.t !== "string" || !Number.isInteger(payload.e))
    return { ok: false, reason: "format" };
  const key = publicKeys().find((k) => k.kid === payload.k);
  if (!key) return { ok: false, reason: "unknown_key" };
  const valid = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKeyFromRaw(key.public_key), Buffer.from(parts[2], "base64url"));
  return valid ? { ok: true, payload } : { ok: false, reason: "signature" };
}

// Untuk script & test: pasangan kunci baru dalam format env.
export function generateSigningKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return {
    TICKET_SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    public_key: rawPublicKey(privateKey),
  };
}
