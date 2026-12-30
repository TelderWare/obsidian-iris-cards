import type { TFile } from "obsidian";
import type IrisCardsPlugin from "../main";
import type { QAVariant } from "../types/exercises";
import { llmMarkingEnabled } from "../ai";
import { getParsedCached } from "./renderers";

/**
 * The variants review may actually ask, given the question-type filter. Review
 * skips a card with none, so anything that counts cards due must use this too:
 * a due date alone doesn't mean there's something to answer.
 */
export function askableVariants(plugin: IrisCardsPlugin, variants: QAVariant[], typeFilter: Set<string>): QAVariant[] {
  let active = variants.filter(v => !v.suspended && !v.rephrase);
  if (!llmMarkingEnabled(plugin)) active = active.filter(v => v.exerciseType !== "List");
  if (typeFilter.size > 0) active = active.filter(v => typeFilter.has(v.exerciseType));
  // "Correct the Mistake" presents a deliberately wrong statement, so it's a
  // poor sole exposure to a fact. If it's the only type left, skip the card
  // rather than reviewing it on its own.
  if (active.every(v => v.exerciseType === "Correct the Mistake")) return [];
  return active;
}

/** The files that have a question review can ask, in the same order. */
export async function filterAskable(plugin: IrisCardsPlugin, files: TFile[], typeFilter: Set<string>): Promise<TFile[]> {
  const askable = await Promise.all(files.map(async file => {
    try {
      return askableVariants(plugin, (await getParsedCached(plugin.app, file)).variants, typeFilter).length > 0;
    } catch {
      return false; // unreadable: review skips it as well
    }
  }));
  return files.filter((_, i) => askable[i]);
}
