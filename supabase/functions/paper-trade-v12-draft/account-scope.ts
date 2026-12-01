export type PaperAccountType = "LEGACY" | "AI" | "MATHEMATICAL";

export interface PaperAccountConfig {
  id: number;
  type: PaperAccountType;
  signalTable: "signals" | "math_signals";
  decisionColumn: "combined_decision" | "direction";
}

export function normalizePaperAccountId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || ![1, 2, 3].includes(id)) {
    throw new Error("account_id must be 1 (legacy), 2 (AI), or 3 (MATHEMATICAL)");
  }
  return id;
}

export function paperAccountConfig(id: number): PaperAccountConfig {
  switch (id) {
    case 1:
      return { id, type: "LEGACY", signalTable: "signals", decisionColumn: "combined_decision" };
    case 2:
      return { id, type: "AI", signalTable: "signals", decisionColumn: "combined_decision" };
    case 3:
      return { id, type: "MATHEMATICAL", signalTable: "math_signals", decisionColumn: "direction" };
    default:
      throw new Error("Unsupported paper account");
  }
}

export function signalDirection(signal: Record<string, unknown>, config: PaperAccountConfig): "LONG" | "SHORT" | null {
  const value = signal[config.decisionColumn];
  return value === "LONG" || value === "SHORT" ? value : null;
}

/** Trade opening requires explicit automation AND must never bypass analysis-only mode. */
export function paperAutomationEnabled(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.automation_enabled === true && settings?.analysis_only !== true;
}
