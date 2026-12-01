import { assertEquals } from "jsr:@std/assert";
import { buildInternalCallHeaders } from "../auto-cycle-v12-draft/internal-call-auth.ts";

Deno.test("AUT-01 normal internal calls do not receive paper-trade secret", () => {
  const headers = buildInternalCallHeaders("server-key");
  assertEquals(headers.Authorization, "Bearer server-key");
  assertEquals(headers.apikey, "server-key");
  assertEquals(headers["x-ego-internal-secret"], undefined);
});

Deno.test("AUT-02 paper-trade internal call receives private header", () => {
  const headers = buildInternalCallHeaders("server-key", "a".repeat(64));
  assertEquals(headers["x-ego-internal-secret"], "a".repeat(64));
});
