import { assertEquals, assertThrows } from "jsr:@std/assert";
import { normalizePaperAccountId, paperAccountConfig, signalDirection } from "../paper-trade-v12-draft/account-scope.ts";

Deno.test("PTS-01 legacy and AI accounts read AI signal source", () => {
  assertEquals(paperAccountConfig(1).signalTable, "signals");
  assertEquals(paperAccountConfig(2).signalTable, "signals");
  assertEquals(paperAccountConfig(2).decisionColumn, "combined_decision");
});

Deno.test("PTS-02 mathematics account reads its own math signal source", () => {
  const config = paperAccountConfig(3);
  assertEquals(config.type, "MATHEMATICAL");
  assertEquals(config.signalTable, "math_signals");
  assertEquals(signalDirection({ direction: "LONG" }, config), "LONG");
  assertEquals(signalDirection({ direction: "WAIT" }, config), null);
});

Deno.test("PTS-03 account IDs outside the allow-list fail closed", () => {
  assertThrows(() => normalizePaperAccountId(0));
  assertThrows(() => normalizePaperAccountId(4));
  assertThrows(() => normalizePaperAccountId("not-a-number"));
});

Deno.test("PTS-04 account IDs are normalized only when safe integers", () => {
  assertEquals(normalizePaperAccountId("2"), 2);
  assertThrows(() => normalizePaperAccountId(2.5));
});
