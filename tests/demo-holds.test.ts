import { describe, expect, test } from "bun:test";
import { assertLocalDatabase, parseMinutes } from "../scripts/demo-holds";

// scripts/demo-holds.ts hanya boleh menyentuh database lokal (Neon ditolak sebelum koneksi dibuat).
describe("demo-holds: penjaga database", () => {
  test("host lokal diterima, Neon dan host lain ditolak", () => {
    expect(assertLocalDatabase("postgres://postgres:postgres@localhost:5432/wavy_local")).toBe("wavy_local");
    expect(assertLocalDatabase("postgres://u:p@127.0.0.1/wavy")).toBe("wavy");
    expect(() => assertLocalDatabase("postgres://u:p@ep-cool-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=require")).toThrow(/lokal/);
    expect(() => assertLocalDatabase("postgres://u:p@db.example.com/wavy")).toThrow(/lokal/);
    expect(() => assertLocalDatabase(undefined)).toThrow(/DATABASE_URL/);
    expect(() => assertLocalDatabase("bukan url")).toThrow(/tidak valid/);
  });

  test("--minutes 1–120, default 10", () => {
    expect(parseMinutes([])).toBe(10);
    expect(parseMinutes(["--minutes=45"])).toBe(45);
    expect(() => parseMinutes(["--minutes=0"])).toThrow();
    expect(() => parseMinutes(["--minutes=500"])).toThrow();
    expect(() => parseMinutes(["--minutes=abc"])).toThrow();
  });
});
