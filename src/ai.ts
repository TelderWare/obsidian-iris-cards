import type IrisCardsPlugin from "./main";
import { hasRelay } from "./api/client";

/**
 * Single source of truth for whether AI-backed features may run. All AI
 * features sit behind the `aiFeatures` master toggle (off by default — the
 * plugin is fully usable without any API), and additionally need a configured
 * backend (local Anthropic key or the Iris Router relay).
 */
export function aiEnabled(plugin: IrisCardsPlugin): boolean {
  return plugin.settings.aiFeatures && (!!plugin.settings.anthropicApiKey || hasRelay());
}

/** Whether Jev is the chosen marker and has a key. It needs no Claude backend:
 * with Jev alone, its verdict always stands. */
export function jevMarkingEnabled(plugin: IrisCardsPlugin): boolean {
  return plugin.settings.aiFeatures && plugin.settings.marker === "jev" && !!plugin.settings.typesafeApiKey;
}

/** Whether any marking backend can run: Claude (key or relay) or Jev. */
export function markingAvailable(plugin: IrisCardsPlugin): boolean {
  return aiEnabled(plugin) || jevMarkingEnabled(plugin);
}

/** Whether typed answers may be marked by AI (vs. local match / self-grade). */
export function llmMarkingEnabled(plugin: IrisCardsPlugin): boolean {
  return markingAvailable(plugin) && plugin.settings.autoMark;
}
