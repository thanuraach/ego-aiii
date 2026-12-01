export interface AtomicCloseInput {
  tradeId: number;
  accountId: number;
  closedAt: string;
  exitPrice: number;
  exitReason: "SL" | "TP2" | "TIMEOUT";
  fees: number;
  pnl: number;
  rMultiple: number;
}

export async function closePaperTradeAtomically(
  client: { rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string } | null }> },
  input: AtomicCloseInput,
): Promise<boolean> {
  const { data, error } = await client.rpc("close_paper_trade_atomic", {
    p_trade_id: input.tradeId,
    p_account_id: input.accountId,
    p_closed_at: input.closedAt,
    p_exit_price: input.exitPrice,
    p_exit_reason: input.exitReason,
    p_fees: input.fees,
    p_pnl: input.pnl,
    p_r_multiple: input.rMultiple,
  });
  if (error) throw new Error(error.message ?? "Atomic trade close failed");
  return data === true;
}
