import { createHash } from "node:crypto";
import { ok, fail, type Result } from "../../types/result";

// Signed upload Cloudinary (PLAN-v3 §5): backend hanya menandatangani parameter; file dikirim langsung
// dari browser ke Cloudinary, jadi API secret tidak pernah sampai ke klien.
// Env: CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET, atau CLOUDINARY_URL
// (cloudinary://<api_key>:<api_secret>@<cloud_name>).

// avatar = foto profil pelanggan (POST /me/avatar/sign); jenis lain hanya untuk backstage
export type UploadKind = "banner" | "poster" | "gallery" | "artist" | "avatar" | "organizer";

const FOLDERS: Record<UploadKind, string> = {
  banner: "wavy/events",
  poster: "wavy/events",
  gallery: "wavy/events",
  artist: "wavy/artists",
  avatar: "wavy/customers",
  organizer: "wavy/organizers", // foto profil & banner profil publik EO
};
const ALLOWED_FORMATS = "jpg,jpeg,png,webp";

export type CloudinaryConfig = { cloudName: string; apiKey: string; apiSecret: string };

export function cloudinaryConfig(env = process.env): CloudinaryConfig | null {
  if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET)
    return { cloudName: env.CLOUDINARY_CLOUD_NAME, apiKey: env.CLOUDINARY_API_KEY, apiSecret: env.CLOUDINARY_API_SECRET };
  if (env.CLOUDINARY_URL) {
    try {
      const u = new URL(env.CLOUDINARY_URL);
      if (u.protocol === "cloudinary:" && u.username && u.password && u.hostname)
        return { cloudName: u.hostname, apiKey: decodeURIComponent(u.username), apiSecret: decodeURIComponent(u.password) };
    } catch {
      return null;
    }
  }
  return null;
}

// https://cloudinary.com/documentation/authentication_signatures — sha1("k1=v1&k2=v2..." + api_secret), kunci urut abjad
export function signParams(params: Record<string, string | number>, apiSecret: string) {
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  return createHash("sha1").update(toSign + apiSecret).digest("hex");
}

export const uploadService = {
  sign(kind: UploadKind, now = Date.now()): Result<{
    cloud_name: string;
    api_key: string;
    timestamp: number;
    folder: string;
    allowed_formats: string;
    signature: string;
    upload_url: string;
  }> {
    const cfg = cloudinaryConfig();
    if (!cfg) return fail(503, "image upload is not configured; paste an image URL instead", "UPLOAD_NOT_CONFIGURED");
    const timestamp = Math.floor(now / 1000);
    const params = { allowed_formats: ALLOWED_FORMATS, folder: FOLDERS[kind], timestamp };
    return ok({
      cloud_name: cfg.cloudName,
      api_key: cfg.apiKey,
      timestamp,
      folder: params.folder,
      allowed_formats: ALLOWED_FORMATS,
      signature: signParams(params, cfg.apiSecret),
      upload_url: `https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/upload`,
    });
  },
};
