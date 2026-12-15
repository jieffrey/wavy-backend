import { describe, expect, test } from "bun:test";
import { call, createCustomer, createEventWithCategory, orderBody, sql } from "./helpers";

describe("Aktivitas Tiket: pembelian + transfer", () => {
  test("pembelian lunas, transfer keluar (pengirim) & masuk (penerima) tercatat; tidak bocor ke akun lain", async () => {
    const { eventId, categoryId } = await createEventWithCategory({ quota: 10 });
    const buyer = await createCustomer();
    const created = await call("POST", "/orders", buyer.token, orderBody(eventId, categoryId, 2));
    expect(created.status).toBe(201);
    expect((await call("POST", `/payments/${created.body.id}/simulate`, buyer.token, {})).status).toBe(200);

    const friend = await createCustomer();
    const [f] = await sql<{ email: string }[]>`UPDATE customers SET name = 'Sari Teman' WHERE id = ${friend.id} RETURNING email`;
    const wallet = await call("GET", "/tickets", buyer.token);
    const ticket = wallet.body.find((t: any) => t.order_id === created.body.id);
    expect((await call("POST", `/tickets/${ticket.id}/transfer`, buyer.token, { to_email: f.email })).status).toBe(200);

    const mine = await call("GET", "/me/ticket-activities", buyer.token);
    expect(mine.status).toBe(200);
    expect(mine.body[0]).toMatchObject({ type: "transfer_out", ticket_id: ticket.id, counterparty: f.email });
    expect(mine.body.find((a: any) => a.type === "purchase")).toMatchObject({
      order_id: created.body.id,
      status: "paid",
      quantity: 2,
    });

    const theirs = await call("GET", "/me/ticket-activities", friend.token);
    expect(theirs.body).toHaveLength(1);
    expect(theirs.body[0]).toMatchObject({ type: "transfer_in", ticket_id: ticket.id });
    expect(theirs.body[0].counterparty).not.toBe(f.email);

    const stranger = await createCustomer();
    expect((await call("GET", "/me/ticket-activities", stranger.token)).body).toEqual([]);
    expect((await call("GET", "/me/ticket-activities")).status).toBe(401);
  });
});
