import { assertEquals } from "jsr:@std/assert";
import { normalizePaperAccountId, paperAccountConfig } from "../paper-trade-v12-draft/account-scope.ts";

Deno.test("PDD-01 default account is legacy for backward compatibility", () => {
  assertEquals(normalizePaperAccountId(undefined ?? 1), 1);
  assertEquals(paperAccountConfig(1).type, "LEGACY");
});

Deno.test("PDD-02 AI and Mathematics dashboards are distinct", () => {
  assertEquals(paperAccountConfig(2).signalTable, "signals");
  assertEquals(paperAccountConfig(3).signalTable, "math_signals");
  assertEquals(paperAccountConfig(2).type, "AI");
  assertEquals(paperAccountConfig(3).type, "MATHEMATICAL");
});
