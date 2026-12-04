import { afterEach, describe, expect, test } from "bun:test";
import { cloudinaryConfig, signParams } from "../src/modules/upload/upload.service";
import { call, createAdmin, createCustomer } from "./helpers";

const saved = { ...process.env };
afterEach(() => {
  for (const k of ["CLOUDINARY_URL", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const clearEnv = () => {
  delete process.env.CLOUDINARY_URL;
  delete process.env.CLOUDINARY_CLOUD_NAME;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;
};

describe("signed upload Cloudinary", () => {
  test("tanda tangan sesuai contoh dokumentasi Cloudinary", () => {
    // contoh resmi: eager=w_400,h_300,c_pad|w_260,h_200,c_crop&public_id=sample_image&timestamp=1315060510 + abcd
    expect(
      signParams({ eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", public_id: "sample_image", timestamp: 1315060510 }, "abcd")
    ).toBe("bfd09f95f331f558cbd1320e67aa8d488770583e");
  });

  test("config dari CLOUDINARY_URL atau variabel terpisah", () => {
    expect(cloudinaryConfig({ CLOUDINARY_URL: "cloudinary://key123:sec%40ret@demo-cloud" })).toEqual({
      cloudName: "demo-cloud",
      apiKey: "key123",
      apiSecret: "sec@ret",
    });
    expect(cloudinaryConfig({})).toBeNull();
  });

  test("POST /backstage/uploads/sign: folder per jenis; tanpa env -> 503; tanpa sesi backstage -> 401", async () => {
    const admin = await createAdmin();
    clearEnv();
    const off = await call("POST", "/backstage/uploads/sign", admin.token, { kind: "banner" });
    expect(off.status).toBe(503);
    expect(off.body.error.code).toBe("UPLOAD_NOT_CONFIGURED");

    process.env.CLOUDINARY_CLOUD_NAME = "demo";
    process.env.CLOUDINARY_API_KEY = "k";
    process.env.CLOUDINARY_API_SECRET = "s";
    const res = await call("POST", "/backstage/uploads/sign", admin.token, { kind: "gallery" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ cloud_name: "demo", api_key: "k", folder: "wavy/events", upload_url: "https://api.cloudinary.com/v1_1/demo/image/upload" });
    expect(res.body.signature).toBe(
      signParams({ allowed_formats: res.body.allowed_formats, folder: "wavy/events", timestamp: res.body.timestamp }, "s")
    );
    expect(JSON.stringify(res.body)).not.toContain('"s"');
    expect((await call("POST", "/backstage/uploads/sign", admin.token, { kind: "artist" })).body.folder).toBe("wavy/artists");
    expect((await call("POST", "/backstage/uploads/sign", admin.token, { kind: "video" })).status).toBe(400);
    const customer = await createCustomer();
    expect((await call("POST", "/backstage/uploads/sign", customer.token, { kind: "banner" })).status).toBe(401);
  });

  test("POST /me/avatar/sign: foto profil pelanggan ke folder wavy/customers; tanpa env -> 503; tanpa token -> 401", async () => {
    const customer = await createCustomer();
    clearEnv();
    const off = await call("POST", "/me/avatar/sign", customer.token);
    expect(off.status).toBe(503);
    expect(off.body.error.code).toBe("UPLOAD_NOT_CONFIGURED");

    process.env.CLOUDINARY_CLOUD_NAME = "demo";
    process.env.CLOUDINARY_API_KEY = "k";
    process.env.CLOUDINARY_API_SECRET = "s";
    const res = await call("POST", "/me/avatar/sign", customer.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ folder: "wavy/customers", upload_url: "https://api.cloudinary.com/v1_1/demo/image/upload" });
    expect(res.body.signature).toBe(
      signParams({ allowed_formats: res.body.allowed_formats, folder: "wavy/customers", timestamp: res.body.timestamp }, "s")
    );
    expect((await call("POST", "/me/avatar/sign")).status).toBe(401);
  });
});
