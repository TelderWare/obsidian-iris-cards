import type { App } from "obsidian";

/**
 * Card properties that only the plugin reads: scheduling state, review
 * history and bookkeeping flags. Elegance hides these from the properties
 * panel. Keys the user is meant to see (tags, module, date, group,
 * content-note, ai-declined's reason) are left out.
 */
export const HIDDEN_CARD_KEYS = [
  "stability",
  "difficulty",
  "repetitions",
  "next-due",
  "last-reviewed",
  "review-log",
  "all-suspended",
  "group-order",
  "waiting",
  "parent-note",
  "split-from",
  "cards-by",
  "ai-cards",
];

interface ElegancePlugin {
  settings?: { hiddenProperties?: string[] };
  saveSettings?: () => Promise<void>;
  applyPropertyPresentation?: () => void;
}

/**
 * Add each key to Elegance's hidden-properties list once. A key offered
 * before is never added again, so one the user unhides stays visible.
 * Returns the keys offered this time (to remember), or null when Elegance
 * isn't installed or enabled, so they can be offered once it is.
 */
export async function hideKeysInElegance(app: App, alreadyOffered: string[]): Promise<string[] | null> {
  const plugins = (app as unknown as { plugins?: { getPlugin(id: string): unknown } }).plugins;
  const elegance = plugins?.getPlugin("elegance") as ElegancePlugin | null | undefined;
  const hidden = elegance?.settings?.hiddenProperties;
  if (!elegance || !Array.isArray(hidden) || !elegance.saveSettings) return null;

  const offered = new Set(alreadyOffered);
  const toOffer = HIDDEN_CARD_KEYS.filter(k => !offered.has(k));
  if (toOffer.length === 0) return [];

  const present = new Set(hidden.map(p => p.toLowerCase()));
  const toAdd = toOffer.filter(k => !present.has(k));
  if (toAdd.length > 0) {
    hidden.push(...toAdd);
    await elegance.saveSettings();
    elegance.applyPropertyPresentation?.();
  }
  return toOffer;
}
