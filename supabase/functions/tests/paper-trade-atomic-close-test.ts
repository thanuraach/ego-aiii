import { assertEquals, assertRejects } from "jsr:@std/assert";
import { closePaperTradeAtomically } from "../paper-trade-v12-draft/atomic-close.ts";

Deno.test("PTC-01 atomic close calls the database transaction with account scope", async () => {
  let calledName = "";
  let calledArgs: Record<string, unknown> = {};
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calledName = name;
      calledArgs = args;
      return { data: true, error: null };
    },
  };
  const closed = await closePaperTradeAtomically(client, {
    tradeId: 77, accountId: 3, closedAt: "2026-12-01T00:00:00.000Z",
    exitPrice: 100, exitReason: "SL", fees: 0.2, pnl: -1.2, rMultiple: -1,
  });
  assertEquals(closed, true);
  assertEquals(calledName, "close_paper_trade_atomic");
  assertEquals(calledArgs.p_trade_id, 77);
  assertEquals(calledArgs.p_account_id, 3);
  assertEquals(calledArgs.p_pnl, -1.2);
});

Deno.test("PTC-02 duplicate close returns false and cannot reapply equity", async () => {
  const client = { rpc: async () => ({ data: false, error: null }) };
  assertEquals(await closePaperTradeAtomically(client, {
    tradeId: 77, accountId: 1, closedAt: "2026-12-01T00:00:00.000Z",
    exitPrice: 100, exitReason: "SL", fees: 0.2, pnl: -1.2, rMultiple: -1,
  }), false);
});

Deno.test("PTC-03 database transaction errors are surfaced", async () => {
  const client = { rpc: async () => ({ data: null, error: { message: "transaction failed" } }) };
  await assertRejects(() => closePaperTradeAtomically(client, {
    tradeId: 77, accountId: 1, closedAt: "2026-12-01T00:00:00.000Z",
    exitPrice: 100, exitReason: "SL", fees: 0.2, pnl: -1.2, rMultiple: -1,
  }), Error, "transaction failed");
});
