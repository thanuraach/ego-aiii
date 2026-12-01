import { assertEquals, assert } from "jsr:@std/assert";
import { handleMathPreviewOptIn } from "../combine-signal-v17-draft/math-preview-route.ts";

class FakeQuery {
  constructor(private table: string, private log: Array<{ table: string; method: string; args: unknown[] }>) {}
  private record(method: string, ...args: unknown[]) {
    this.log.push({ table: this.table, method, args });
    return this;
  }
  select(...args: unknown[]) { return this.record("select", ...args); }
  eq(...args: unknown[]) { return this.record("eq", ...args); }
  in(...args: unknown[]) { return this.record("in", ...args); }
  lte(...args: unknown[]) { return this.record("lte", ...args); }
  lt(...args: unknown[]) { return this.record("lt", ...args); }
  not(...args: unknown[]) { return this.record("not", ...args); }
  order(...args: unknown[]) { return this.record("order", ...args); }
  limit(...args: unknown[]) { return this.record("limit", ...args); }
  maybeSingle() {
    this.record("maybeSingle");
    return Promise.resolve({
      data: this.table === "paper_account_settings" ? { min_risk_reward: 2 } : null,
      error: null,
    });
  }
  then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
    const data = this.table === "risk_settings" ? { min_risk_reward: 2 } : [];
    return Promise.resolve({ data, error: null }).then(resolve, reject);
  }
}

function fakeSupabase() {
  const log: Array<{ table: string; method: string; args: unknown[] }> = [];
  return {
    log,
    client: {
      from(table: string) {
        log.push({ table, method: "from", args: [] });
        return new FakeQuery(table, log);
      },
    },
  };
}
function makeRequest() {
  return new Request("https://draft.invalid/functions/v1/combine-signal", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-token" },
    body: JSON.stringify({ math_preview: true, symbol: "BTCUSDT", interval: "15m" }),
  });
}

Deno.test("MR-01 non-opt-in request falls through without any Mathematics repository reads", async () => {
  const fake = fakeSupabase();
  const result = await handleMathPreviewOptIn(
    makeRequest(),
    { symbol: "BTCUSDT", interval: "15m" },
    fake.client,
  );
  assertEquals(result, null);
  assertEquals(fake.log.length, 0);
});

Deno.test("MR-02 explicit opt-in uses only SELECT-style reads and returns WAIT for absent data", async () => {
  const fake = fakeSupabase();
  const response = await handleMathPreviewOptIn(
    makeRequest(),
    { math_preview: true, symbol: "BTCUSDT", interval: "15m" },
    fake.client,
  );
  assert(response);
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.status, "WAIT");
  assertEquals(body.signals_created, 0);
  assertEquals(body.paper_trades_created, 0);
  assertEquals(body.real_orders_placed, 0);

  const tables = fake.log.filter((x) => x.method === "from").map((x) => x.table);
  assertEquals(tables.filter((x) => x === "indicators").length, 1);
  assertEquals(tables.filter((x) => x === "candles").length, 8);
  assertEquals(tables.filter((x) => x === "paper_trades").length, 1);
  assertEquals(tables.filter((x) => x === "paper_account_settings").length, 1);
  assertEquals(tables.includes("ai_analyses"), false);
  assert(fake.log.every((x) => !["insert", "update", "upsert", "delete"].includes(x.method)));
  assert(fake.log.some((x) => x.table === "paper_trades" && x.method === "lt" && x.args[0] === "pnl"));
});
