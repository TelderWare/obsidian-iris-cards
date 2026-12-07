import { requestUrl } from "obsidian";

/**
 * TypeSafe's Jev: a fast "System One" decision model. It reads a state, answers
 * typed questions about it, and returns probabilities rather than prose —
 * which suits marking: "is this answer right?" is a yes/no decision, and the
 * probability says how sure it is.
 *
 * API: POST https://api.typesafe.ai/v1/systemone, Bearer key from
 * console.typesafe.ai. Only the question types marking uses are typed here.
 */

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-latest";
const TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;

export type JevQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> };

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> };

let jevKey = "";

/** Set (or clear, with "") the key marking uses; the plugin calls this whenever
 * settings load or change, so marking code needs no plugin reference. */
export function configureJev(key: string): void { jevKey = key; }
export function jevConfigured(): boolean { return !!jevKey; }

export async function jevDecide(
  state: unknown,
  questions: Record<string, JevQuestion>,
): Promise<Record<string, JevAnswer>> {
  if (!jevKey) throw new Error("No TypeSafe API key for Jev.");
  let lastError: Error = new Error("Jev request failed");
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 500 * 2 ** (attempt - 1)));
    const res = await Promise.race([
      requestUrl({
        url: ENDPOINT,
        method: "POST",
        headers: { "Authorization": `Bearer ${jevKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, state, questions }),
        throw: false,
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Jev timed out")), TIMEOUT_MS)),
    ]);
    const body = parseJson(res.text);
    if (res.status === 200) {
      const answers = body?.answers as Record<string, JevAnswer> | undefined;
      if (!answers) throw new Error("Jev returned no answers");
      return answers;
    }
    lastError = new Error(`Jev ${res.status}: ${describeError(body)}`);
    // Rate-limited or overloaded: worth another go. Anything else won't change.
    if (res.status !== 429 && res.status !== 529) break;
  }
  throw lastError;
}

function parseJson(text: string): any {
  try { return JSON.parse(text); } catch { return null; }
}

function describeError(body: any): string {
  const detail = body?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d: any) => d?.msg).filter(Boolean).join("; ") || "invalid request";
  return "request failed";
}
