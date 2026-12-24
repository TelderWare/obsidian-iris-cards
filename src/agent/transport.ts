import type Anthropic from "@anthropic-ai/sdk";
import { getRelay, postMessages } from "../api/client";

/**
 * How the agent reaches Claude: a direct Messages API call with the user's own
 * key, or the Iris Router relay when it's mounted (the relay takes a Messages
 * API body and returns the response JSON).
 *
 * Only the SDK's types are used. Its code is left out of the bundle: it was
 * nearly two-thirds of main.js, and Obsidian parsed all of it at start-up.
 */

/** Agent turns think and call tools, so they get far longer than the 30 s a
 * one-shot generation call does (the SDK's own default is ten minutes). */
const AGENT_TIMEOUT_MS = 10 * 60_000;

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
  const res = await postMessages(
    apiKey,
    { ...body, fallbacks: "default" },
    { betas: ["server-side-fallback-2026-07-01"], timeoutMs: AGENT_TIMEOUT_MS },
  );
  return res as unknown as Anthropic.Beta.BetaMessage;
}
