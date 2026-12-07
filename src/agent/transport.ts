import Anthropic from "@anthropic-ai/sdk";
import { requestUrl } from "obsidian";
import { getRelay } from "../api/client";

/**
 * How the agent reaches Claude: the official SDK with the user's own key, or
 * the Iris Router relay when it's mounted (the relay takes a Messages API body
 * and returns the response JSON).
 *
 * The SDK goes over Obsidian's requestUrl rather than the renderer's fetch:
 * requestUrl isn't subject to CORS, and it's what works on mobile.
 */

let cached: { key: string; client: Anthropic } | null = null;

/** fetch() over requestUrl. Bodies arrive whole, which is fine: the agent
 * makes plain (non-streaming) requests. */
const obsidianFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
  const res = await requestUrl({
    url,
    method: init?.method ?? "GET",
    headers,
    body: typeof init?.body === "string" ? init.body : undefined,
    throw: false,
  });
  return new Response(res.arrayBuffer, { status: res.status, headers: res.headers });
};

function client(apiKey: string): Anthropic {
  if (cached?.key !== apiKey) {
    cached = {
      key: apiKey,
      client: new Anthropic({ apiKey, fetch: obsidianFetch as typeof fetch, dangerouslyAllowBrowser: true }),
    };
  }
  return cached.client;
}

export type AgentRequest = Omit<Anthropic.Beta.MessageCreateParamsNonStreaming, "betas">;

/**
 * Send one Messages request. Direct calls add server-side refusal fallbacks
 * (a declined request is re-run on another model inside the same call); the
 * relay gets the plain body, since it may not forward beta headers.
 */
export async function sendMessage(apiKey: string, body: AgentRequest, relayPriority?: number): Promise<Anthropic.Beta.BetaMessage> {
  const relay = getRelay();
  if (relay?.request) {
    return relay.request(body, { priority: relayPriority, callerId: "iris-cards:agent" });
  }
  if (!apiKey) throw new Error("No Anthropic API key and no relay.");
  return client(apiKey).beta.messages.create({
    ...body,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
}
