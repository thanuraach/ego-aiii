import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
  createGeminiAnalysisClient,
  GeminiAnalysisError,
} from "../_shared/gemini-analysis-client.ts";

const BASE = {
  supabaseUrl: "https://example.supabase.co/",
  serviceRoleKey: "server-only-test-key",
};

Deno.test("GQ-01 automatic requests route through the existing Gemini function with automatic usage type", async () => {
  let calledUrl = "";
  let calledInit: RequestInit | undefined;
  const client = createGeminiAnalysisClient({
    ...BASE,
    fetcher: async (input, init) => {
      calledUrl = String(input);
      calledInit = init;
      return Response.json({
        ok: true,
        quota: { allowed: true, automatic_used: 1, automatic_limit: 18, manual_used: 0, manual_limit: 2 },
      });
    },
  });

  const result = await client.analyze({ symbol: "btcusdt", interval: "15m", usageType: "automatic" });
  assertEquals(calledUrl, "https://example.supabase.co/functions/v1/ai-analyze-gemini");
  assertEquals(calledInit?.method, "POST");
  assertEquals((calledInit?.headers as Record<string, string>).authorization, "Bearer server-only-test-key");
  assertEquals(JSON.parse(String(calledInit?.body)), {
    symbol: "BTCUSDT", interval: "15m", usage_type: "automatic",
  });
  assertEquals(result.quota?.automatic_limit, 18);
});

Deno.test("GQ-02 manual requests use the same endpoint and manual quota bucket", async () => {
  let body: any;
  const client = createGeminiAnalysisClient({
    ...BASE,
    fetcher: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ ok: true, quota: { allowed: true, manual_used: 1, manual_limit: 2 } });
    },
  });
  await client.analyze({ symbol: "ETHUSDT", interval: "1h", usageType: "manual" });
  assertEquals(body.usage_type, "manual");
});

Deno.test("GQ-03 quota exhaustion is returned as an error and is not retried or bypassed", async () => {
  let calls = 0;
  const client = createGeminiAnalysisClient({
    ...BASE,
    fetcher: async () => {
      calls++;
      return Response.json({
        ok: false, error: "Daily Gemini quota exhausted",
        quota: { allowed: false, automatic_used: 18, automatic_limit: 18 },
      }, { status: 429 });
    },
  });
  const error = await assertRejects(
    () => client.analyze({ symbol: "BTCUSDT", interval: "15m", usageType: "automatic" }),
    GeminiAnalysisError,
  );
  assertEquals(error.status, 429);
  assertEquals((error.quota as any).automatic_used, 18);
  assertEquals(calls, 1);
});

Deno.test("GQ-04 invalid usage type and malformed symbols are rejected before any request", async () => {
  let calls = 0;
  const client = createGeminiAnalysisClient({
    ...BASE,
    fetcher: async () => { calls++; return Response.json({ ok: true }); },
  });
  await assertRejects(
    () => client.analyze({ symbol: "BTCUSDT", interval: "15m", usageType: "other" as any }),
    Error,
  );
  await assertRejects(
    () => client.analyze({ symbol: "BTC/USDT", interval: "15m", usageType: "manual" }),
    Error,
  );
  assertEquals(calls, 0);
});
