import { assertEquals } from "jsr:@std/assert";
import {
  authorizePaperTradeRequest,
  constantTimeEqual,
} from "../paper-trade-v12-draft/authorization.ts";

function request(method = "POST", secret?: string) {
  const headers = new Headers();
  if (secret !== undefined) headers.set("x-ego-internal-secret", secret);
  return new Request("https://draft.invalid/paper-trade", { method, headers });
}

Deno.test("PTA-01 exact secrets compare equal", () => {
  assertEquals(constantTimeEqual("a".repeat(40), "a".repeat(40)), true);
});

Deno.test("PTA-02 different secrets and lengths are rejected", () => {
  assertEquals(constantTimeEqual("a".repeat(40), "b".repeat(40)), false);
  assertEquals(constantTimeEqual("short", "longer"), false);
});

Deno.test("PTA-03 missing server secret fails closed", async () => {
  const response = authorizePaperTradeRequest(request(), undefined);
  assertEquals(response?.status, 503);
  assertEquals((await response!.json()).error, "internal_auth_not_configured");
});

Deno.test("PTA-04 missing or wrong request secret is rejected", async () => {
  const missing = authorizePaperTradeRequest(request(), "s".repeat(40));
  const wrong = authorizePaperTradeRequest(request("POST", "x".repeat(40)), "s".repeat(40));
  assertEquals(missing?.status, 401);
  assertEquals(wrong?.status, 401);
});

Deno.test("PTA-05 valid internal secret is accepted", () => {
  assertEquals(authorizePaperTradeRequest(
    request("POST", "s".repeat(40)), "s".repeat(40),
  ), null);
});

Deno.test("PTA-06 non-POST request is rejected", () => {
  const response = authorizePaperTradeRequest(
    request("GET", "s".repeat(40)), "s".repeat(40),
  );
  assertEquals(response?.status, 405);
});
