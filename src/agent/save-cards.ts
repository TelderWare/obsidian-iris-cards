import { TFile } from "obsidian";
import type IrisCardsPlugin from "../main";
import { getParentNoteName } from "../scheduler";
import type { AgentCard } from "./card-agent";

/** Frontmatter mark on card files the agent wrote cards for, so edits to them
 * can be learned from (see style.ts). */
export const AGENT_MARK = "cards-by";

/** Frontmatter on a fact the card writer should leave alone: "off" when the
 * learner chose to write its cards by hand, "declined" when the writer found
 * nothing worth testing (the reason goes in `ai-declined`). */
export const AI_CARDS_KEY = "ai-cards";

const unitKey = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Write the agent's cards. Cards are grouped by the knowledge unit they test:
 * the first unit's cards go on `target` (the captured fact's own file), and
 * each further unit gets a card file of its own — its body the unit statement
 * under the same context line — so separate claims are scheduled separately
 * instead of taking turns on one card. Returns each file written with the
 * unit it holds.
 */
export async function saveAgentCards(
  plugin: IrisCardsPlugin,
  target: TFile,
  cards: AgentCard[],
  contextLine: string,
  /** Where split-off cards come from; read from `target` when not given (a
   * just-created target isn't indexed yet, so capture passes it). */
  source?: { file: TFile; module?: string; date?: string },
): Promise<{ file: TFile; unit: string }[]> {
  const groups = new Map<string, AgentCard[]>();
  for (const c of cards) {
    const k = unitKey(c.unit);
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const cardsFolder = plugin.settings.cardsFolder.trim() || "Iris Cards";
  const files: { file: TFile; unit: string }[] = [];
  let first = true;
  for (const group of groups.values()) {
    let file = target;
    if (!first) {
      const body = contextLine ? `${contextLine}\n\n${group[0].unit}` : group[0].unit;
      file = await plugin.cardStore.createCard(cardsFolder, body, source ?? sourceOf(plugin, target));
      await plugin.app.fileManager.processFrontMatter(file, (fm) => {
        fm["split-from"] = `[[${target.basename}]]`;
      });
    }
    first = false;
    await plugin.cardStore.updateVariants(file, (vs, eligible) => {
      vs.push(...group.map(c => c.variant));
      // Eligible lists what was made, so nothing reads the card as unfinished.
      for (const c of group) if (!eligible.includes(c.variant.exerciseType)) eligible.push(c.variant.exerciseType);
    });
    await plugin.app.fileManager.processFrontMatter(file, (fm) => { fm[AGENT_MARK] = "agent"; });
    plugin.qaCache.delete(file.path);
    files.push({ file, unit: group[0].unit });
  }
  return files;
}

/** The source note a card came from, so a split-off card inherits it. */
function sourceOf(plugin: IrisCardsPlugin, card: TFile): { file: TFile; module?: string; date?: string } | undefined {
  const fm = plugin.app.metadataCache.getFileCache(card)?.frontmatter;
  const name = getParentNoteName(fm);
  const file = name ? plugin.app.metadataCache.getFirstLinkpathDest(name, card.path) : null;
  if (!file) return undefined;
  return { file, module: fm?.["module"] ?? undefined, date: fm?.["date"] ?? undefined };
}

/** The "(Context: …)" line at the top of a card body, if any. */
export function contextLineOf(body: string): string {
  return body.split("\n").find(l => /^\s*\(Context:/i.test(l))?.trim() ?? "";
}
