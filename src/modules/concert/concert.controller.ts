import type { Context } from "hono";
import type { AppEnv } from "../../middleware/auth.middleware";
import { respond } from "../../types/result";
import { parsePositiveId } from "../../utils/id";
import { concertService } from "./concert.service";

// id bukan bilangan bulat positif (abc, 1.5, -1, 0, terlalu besar) = konser tidak ada: 404, bukan 500
const withConcertId =
  (fn: (c: Context<AppEnv>, id: number) => Promise<Response>) => async (c: Context<AppEnv>) => {
    const id = parsePositiveId(c.req.param("id"));
    return id === null ? c.json({ error: "concert not found" }, 404) : fn(c, id);
  };

export const concertController = {
  list: async (c: Context<AppEnv>) =>
    respond(c)(await concertService.list(c.req.query("category"), c.req.query("q"))),
  detail: withConcertId(async (c, id) => respond(c)(await concertService.detail(id))),
  notifyMe: withConcertId(async (c, id) => respond(c)(await concertService.notifyMe(c.get("customerId"), id))),
  cancelNotifyMe: withConcertId(async (c, id) =>
    respond(c)(await concertService.cancelNotifyMe(c.get("customerId"), id))
  ),
};
