import { describe, expect, test } from "bun:test";
import { parsePositiveId } from "../src/utils/id";
import { call, createCustomer, createEventWithCategory } from "./helpers";

const INVALID = ["abc", "1.5", "-1", "0", "01", "1e3", "0x10", "%20", "99999999999999999999", "9007199254740993"];

describe("parsePositiveId", () => {
  test("menerima bilangan bulat positif", () => {
    expect(parsePositiveId("1")).toBe(1);
    expect(parsePositiveId("42")).toBe(42);
    expect(parsePositiveId("9007199254740991")).toBe(9007199254740991);
  });
  test("menolak selain bilangan bulat positif", () => {
    for (const raw of [...INVALID, "", undefined]) expect(parsePositiveId(raw)).toBeNull();
  });
});

describe("GET /concerts/:id dengan id tidak valid", () => {
  test("404 concert not found, bukan 500", async () => {
    for (const raw of INVALID) {
      const res = await call("GET", `/concerts/${raw}`);
      expect({ raw, status: res.status }).toEqual({ raw, status: 404 });
      expect(res.body).toEqual({ error: "concert not found" });
    }
  });

  test("notify-me juga 404 untuk id tidak valid", async () => {
    const cust = await createCustomer();
    for (const method of ["POST", "DELETE"]) {
      const res = await call(method, "/concerts/abc/notify-me", cust.token);
      expect(res.status).toBe(404);
    }
  });

  test("id valid tetap jalan; id valid yang tidak ada = 404", async () => {
    const { eventId } = await createEventWithCategory();
    expect((await call("GET", `/concerts/${eventId}`)).status).toBe(200);
    expect((await call("GET", `/concerts/${Number(eventId) + 100000}`)).status).toBe(404);
  });
});
