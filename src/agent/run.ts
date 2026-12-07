import { TFile } from "obsidian";
import type IrisCardsPlugin from "../main";
import { getParentNoteName } from "../scheduler";
import { parseQABlock } from "../types/qa-block";
import { runCardAgent, type AgentMode, type AgentResult } from "./card-agent";
import { readStyleNotes } from "./style";

/** Longest stretch of a source note handed to the agent. */
const MAX_SOURCE_CHARS = 6000;
/** Most existing questions listed for it. */
const MAX_LISTED = 40;

export interface WriteCardsOpts {
  fact: string;
  mode: AgentMode;
  /** The note the fact came from, if known. */
  sourceFile: TFile | null;
  retry?: { note: string; previous: string[] };
  repair?: { label: string; type: string; reason: string };
  onProgress?: (text: string) => void;
  relayPriority?: number;
}

/** Run the card writer for one fact, with the vault wired in as its context. */
export async function writeCardsFor(plugin: IrisCardsPlugin, opts: WriteCardsOpts): Promise<AgentResult> {
  return runCardAgent({
    fact: opts.fact,
    mode: opts.mode,
    apiKey: plugin.settings.anthropicApiKey,
    model: plugin.settings.cardAgentModel,
    styleNotes: await readStyleNotes(plugin),
    retry: opts.retry,
    repair: opts.repair,
    onProgress: opts.onProgress,
    relayPriority: opts.relayPriority,
    readSource: async () => opts.sourceFile ? sectionAround(await plugin.app.vault.cachedRead(opts.sourceFile), opts.fact) : "",
    listCards: async () => opts.sourceFile ? existingQuestions(plugin, opts.sourceFile) : [],
  });
}

/** The note a card file was captured from. */
export function parentNoteOf(plugin: IrisCardsPlugin, card: TFile): TFile | null {
  const name = getParentNoteName(plugin.app.metadataCache.getFileCache(card)?.frontmatter);
  return name ? plugin.app.metadataCache.getFirstLinkpathDest(name, card.path) : null;
}

/**
 * The heading section of `note` that holds the fact: found by the fact's own
 * opening words, else by the last heading named in its "(Context: …)" line,
 * else the start of the note.
 */
function sectionAround(note: string, fact: string): string {
  const text = note.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = text.split("\n");
  const plain = fact.split("\n").filter(l => l.trim() && !/^\s*\(Context:/i.test(l)).join(" ").trim();
  const probe = plain.slice(0, 40).toLowerCase();
  let at = probe ? lines.findIndex(l => l.toLowerCase().includes(probe)) : -1;
  if (at === -1) {
    const ctx = fact.match(/\(Context:\s*([^)]*)\)/i)?.[1].split(",").map(s => s.trim()).filter(Boolean) ?? [];
    const heading = ctx[ctx.length - 1]?.toLowerCase();
    if (heading) at = lines.findIndex(l => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase() === heading);
  }
  if (at === -1) return text.slice(0, MAX_SOURCE_CHARS);

  const level = (l: string) => l.match(/^(#{1,6})\s/)?.[1].length ?? 0;
  let start = at;
  while (start > 0 && level(lines[start]) === 0) start--;
  const own = level(lines[start]) || 7;
  let end = at + 1;
  while (end < lines.length && !(level(lines[end]) > 0 && level(lines[end]) <= own)) end++;
  return lines.slice(start, end).join("\n").slice(0, MAX_SOURCE_CHARS);
}

/** Questions already made from `note`, one line each. */
async function existingQuestions(plugin: IrisCardsPlugin, note: TFile): Promise<string[]> {
  const prefix = (plugin.settings.cardsFolder.trim() || "Iris Cards") + "/";
  const cards = plugin.app.vault.getMarkdownFiles().filter(f =>
    f.path.startsWith(prefix) && getParentNoteName(plugin.app.metadataCache.getFileCache(f)?.frontmatter) === note.basename);
  const out: string[] = [];
  for (const card of cards) {
    if (out.length >= MAX_LISTED) break;
    try {
      for (const v of parseQABlock(await plugin.app.vault.cachedRead(card)).variants) {
        if (!v.suspended) out.push(`${v.exerciseType}: ${v.question.split("\n")[0]}`);
      }
    } catch { /* unreadable card */ }
  }
  return out.slice(0, MAX_LISTED);
}
