import { createMathPreviewHandler } from "./math-preview-handler.ts";
import { createSupabaseMathPreviewRepository } from "./math-preview-supabase-repository.ts";

/**
 * Returns a response only for explicit math_preview opt-in.
 * A null return means the caller should continue the legacy v16 route.
 */
export async function handleMathPreviewOptIn(
  req: Request,
  body: Record<string, unknown>,
  supabase: any,
): Promise<Response | null> {
  if (body.math_preview !== true) return null;

  const mathHandler = createMathPreviewHandler(
    createSupabaseMathPreviewRepository(supabase),
  );
  const mathRequest = new Request(req.url, {
    method: "POST",
    headers: req.headers,
    body: JSON.stringify(body),
  });
  return await mathHandler(mathRequest);
}
