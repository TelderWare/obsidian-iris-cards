import { App, requestUrl } from "obsidian";

// ─── Relay integration ─────────────────────────────────────────

let _app: App | undefined;
export function setRelayApp(app: App): void { _app = app; }
export function hasRelay(): boolean { return !!(_app as any)?.irisRelay; }
/**
 * Return the iris-router relay instance if mounted, else undefined. Use this
 * when you need methods beyond `request()` (classify, nli, embed). Always
 * null-check the return AND the specific method before calling.
 */
export function getRelay(): any | undefined { return (_app as any)?.irisRelay; }

// ─── Shared API Helpers ─────────────────────────────────────────

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;
const INITIAL_BACKOFF_MS = 1_000;

function apiHeaders(apiKey: string, betas?: string[]) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": API_VERSION,
  };
  if (betas?.length) headers["anthropic-beta"] = betas.join(",");
  return headers;
}

async function apiRequest(apiKey: string, body: object, relayPriority?: number): Promise<Record<string, unknown>> {
  // Route through Iris Relay when available
  const relay = (_app as any)?.irisRelay;
  if (relay) return relay.request(body, { priority: relayPriority, callerId: "iris-cards:generate" });
  return postMessages(apiKey, body);
}

/**
 * POST one Messages API request straight to Anthropic, retrying rate limits,
 * server errors and timeouts with backoff. Plain requestUrl rather than the
 * SDK: the SDK was most of the plugin's code and slowed Obsidian's start-up.
 */
export async function postMessages(
  apiKey: string, body: object,
  opts: { betas?: string[]; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, INITIAL_BACKOFF_MS * Math.pow(2, attempt - 1)));
    }
    try {
      const response = await Promise.race([
        requestUrl({
          url: API_URL,
          method: "POST",
          headers: apiHeaders(apiKey, opts.betas),
          body: JSON.stringify(body),
          throw: false,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Request timed out")), timeoutMs),
        ),
      ]);
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(response.json?.error?.message ?? `API ${response.status}`);
        continue;
      }
      if (response.status >= 400) {
        const msg = response.json?.error?.message ?? `API ${response.status}`;
        throw new Error(msg);
      }
      return response.json;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      if (attempt < MAX_RETRIES && (
        lastError.message.includes("timed out") ||
        lastError.message.includes("429") ||
        /\b5\d{2}\b/.test(lastError.message)
      )) {
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error("All retries exhausted");
}

/** Structured outputs need every object closed to extra keys. */
function closeObjects(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closeObjects);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) out[k] = closeObjects(v);
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

/**
 * Ask Claude for a JSON answer shaped by `tool`'s input schema, and return it.
 * Uses structured outputs rather than a forced tool call: the 5.5 models
 * reject forced tool_choice, and they think before answering, so max_tokens
 * leaves room for that on top of the answer itself.
 */
export async function callClaudeTool<T>(
  apiKey: string, model: string, system: string,
  content: string | unknown[], tool: object, maxTokens: number,
): Promise<T> {
  const schema = closeObjects((tool as { input_schema: object }).input_schema);
  const body: Record<string, unknown> = {
    model, max_tokens: maxTokens + 8000, system,
    messages: [{ role: "user", content }],
    output_config: { format: { type: "json_schema", schema }, effort: "low" },
  };
  const json = await apiRequest(apiKey, body);
  if (json?.stop_reason === "refusal") throw new Error("Claude declined to answer.");
  const text = (json?.content as { type: string; text?: string }[] | undefined)
    ?.find((b) => b.type === "text")?.text;
  if (!text) throw new Error("No answer from Claude.");
  return JSON.parse(text) as T;
}
