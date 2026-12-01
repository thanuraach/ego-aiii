/**
 * Server-only client for the existing Gemini Edge Function.
 *
 * IMPORTANT: ai-analyze-gemini is the single quota authority. It calls
 * reserve_gemini_quota(), which enforces the shared 18 automatic + 2 manual
 * daily allowance. Never call the Gemini API or reserve the quota directly
 * from a new worker; route every request through this client.
 */
export type GeminiUsageType = "automatic" | "manual";

export interface GeminiAnalysisRequest {
  symbol: string;
  interval: string;
  usageType: GeminiUsageType;
}

export interface GeminiClientOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetcher?: typeof fetch;
}

export interface GeminiAnalysisResult {
  ok: true;
  quota?: {
    allowed?: boolean;
    usage_type?: GeminiUsageType;
    automatic_used?: number;
    automatic_limit?: number;
    manual_used?: number;
    manual_limit?: number;
    total_used?: number;
    total_limit?: number;
    quota_date?: string;
  };
  [key: string]: unknown;
}

export class GeminiAnalysisError extends Error {
  readonly status: number;
  readonly quota: unknown;

  constructor(message: string, status: number, quota: unknown = null) {
    super(message);
    this.name = "GeminiAnalysisError";
    this.status = status;
    this.quota = quota;
  }
}

const TIMEFRAMES = new Set(["5m", "15m", "30m", "1h", "4h", "8h", "1d", "1w"]);

export function createGeminiAnalysisClient(options: GeminiClientOptions) {
  const baseUrl = options.supabaseUrl.replace(/\/+$/, "");
  const fetcher = options.fetcher ?? fetch;

  if (!baseUrl || !options.serviceRoleKey) {
    throw new Error("Gemini server client configuration is incomplete");
  }

  return {
    async analyze(request: GeminiAnalysisRequest): Promise<GeminiAnalysisResult> {
      const symbol = request.symbol.toUpperCase();
      if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol)) {
        throw new Error("Invalid Binance USDT perpetual symbol");
      }
      if (!TIMEFRAMES.has(request.interval)) {
        throw new Error("Unsupported Gemini analysis timeframe");
      }
      if (request.usageType !== "automatic" && request.usageType !== "manual") {
        throw new Error("Gemini usage type must be automatic or manual");
      }

      const response = await fetcher(`${baseUrl}/functions/v1/ai-analyze-gemini`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.serviceRoleKey}`,
          apikey: options.serviceRoleKey,
        },
        body: JSON.stringify({
          symbol,
          interval: request.interval,
          usage_type: request.usageType,
        }),
      });

      let payload: any;
      try {
        payload = await response.json();
      } catch {
        throw new GeminiAnalysisError("Gemini Edge Function returned invalid JSON", response.status);
      }

      if (!response.ok || payload?.ok !== true) {
        throw new GeminiAnalysisError(
          String(payload?.error ?? "Gemini analysis failed"),
          response.status,
          payload?.quota ?? null,
        );
      }

      return payload as GeminiAnalysisResult;
    },
  };
}
