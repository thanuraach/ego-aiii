import { assertEquals } from "jsr:@std/assert";
import { paperAutomationEnabled } from "../paper-trade-v12-draft/account-scope.ts";

Deno.test("Automation is disabled when settings are absent", () => {
  assertEquals(paperAutomationEnabled(undefined), false);
  assertEquals(paperAutomationEnabled(null), false);
});

Deno.test("Analysis-only mode blocks paper-trade opening even if automation is toggled on", () => {
  assertEquals(paperAutomationEnabled({ automation_enabled: true, analysis_only: true }), false);
  assertEquals(paperAutomationEnabled({ automation_enabled: true, analysis_only: false }), true);
});

Deno.test("Automation is fail-closed unless explicitly true", () => {
  assertEquals(paperAutomationEnabled({ automation_enabled: false }), false);
  assertEquals(paperAutomationEnabled({ automation_enabled: 1 }), false);
  assertEquals(paperAutomationEnabled({ automation_enabled: true }), true);
});
