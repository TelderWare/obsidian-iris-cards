import { normalizePath, TFile } from "obsidian";
import type IrisCardsPlugin from "../main";
import { aiEnabled } from "../ai";
import { sendMessage, type AgentRequest } from "./transport";

/**
 * Learning the learner's preferences. Every rejection, edit and retry note on
 * the agent's cards is logged; once enough pile up, one call folds them into
 * `Card style.md` — an ordinary vault note the learner can read and edit, and
 * which every agent run is given.
 */

export interface FeedbackEntry {
  at: string;
  /** "cheated" is what "too-easy" was called in older logs. */
  kind: "rejected" | "edited" | "retry-note" | "too-easy" | "cheated";
  type?: string;
  before?: string;
  after?: string;
  note?: string;
}

interface FeedbackLog { entries: FeedbackEntry[]; consumed: number }

/** Unfolded entries that trigger a rewrite of the style note. */
const CONDENSE_AFTER = 8;
const MAX_ENTRIES = 200;

const logPath = (plugin: IrisCardsPlugin) => normalizePath(`${plugin.manifest.dir}/agent-feedback.json`);
const stylePath = (plugin: IrisCardsPlugin) => normalizePath(plugin.settings.cardStylePath.trim() || "Card style.md");

async function readLog(plugin: IrisCardsPlugin): Promise<FeedbackLog> {
  try {
    const raw = await plugin.app.vault.adapter.read(logPath(plugin));
    const log = JSON.parse(raw) as FeedbackLog;
    if (Array.isArray(log.entries)) return log;
  } catch { /* no log yet */ }
  return { entries: [], consumed: 0 };
}

async function writeLog(plugin: IrisCardsPlugin, log: FeedbackLog): Promise<void> {
  await plugin.app.vault.adapter.write(logPath(plugin), JSON.stringify(log, null, 1));
}

/** The style note's text, without frontmatter; empty when there is none. */
export async function readStyleNotes(plugin: IrisCardsPlugin): Promise<string> {
  const file = plugin.app.vault.getAbstractFileByPath(stylePath(plugin));
  if (!(file instanceof TFile)) return "";
  const text = await plugin.app.vault.cachedRead(file);
  return text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

const STYLE_HEADER = "---\ndescription: How Iris Cards writes your cards. Edit freely — the card writer reads this on every run.\n---\n";

/** Open the style note, creating it (empty) first if needed. */
export async function openStyleNote(plugin: IrisCardsPlugin): Promise<void> {
  const path = stylePath(plugin);
  let file = plugin.app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) {
    file = await plugin.app.vault.create(path, STYLE_HEADER + "- \n");
  }
  await plugin.app.workspace.getLeaf(false).openFile(file as TFile);
}

let condensing = false;

export async function recordFeedback(plugin: IrisCardsPlugin, entries: Omit<FeedbackEntry, "at">[]): Promise<void> {
  if (entries.length === 0) return;
  const log = await readLog(plugin);
  const at = new Date().toISOString();
  log.entries.push(...entries.map(e => ({ ...e, at })));
  // Keep only a window; anything already folded in can go first.
  const overflow = log.entries.length - MAX_ENTRIES;
  if (overflow > 0) {
    log.entries.splice(0, overflow);
    log.consumed = Math.max(0, log.consumed - overflow);
  }
  await writeLog(plugin, log);
  if (log.entries.length - log.consumed >= CONDENSE_AFTER && !condensing && aiEnabled(plugin)) {
    void condenseStyle(plugin).catch(err => console.debug("[Iris] style condense failed", err));
  }
}

const CONDENSE_PROMPT = `You maintain a short note of one learner's flashcard preferences, read by the assistant that writes their cards. Given the current note and new feedback (cards they rejected or edited, and notes they wrote when asking for a retry), return the updated note.

Write plain Markdown bullet points, each a concrete, general preference ("Keep answers to a few words", "No True/False cards", "Ask for mechanisms, not definitions"). Infer a preference only from a pattern or an explicit note, never from a single ambiguous edit. Keep every existing bullet unless new feedback contradicts it: the learner may have written those themselves. At most 15 bullets. Return only the note.`;

async function condenseStyle(plugin: IrisCardsPlugin): Promise<void> {
  condensing = true;
  try {
    const log = await readLog(plugin);
    const fresh = log.entries.slice(log.consumed);
    if (fresh.length === 0) return;
    const current = await readStyleNotes(plugin);
    const feedback = fresh.map(e => {
      const bits = [e.kind, e.type && `type: ${e.type}`, e.before && `card: ${e.before}`, e.after && `changed to: ${e.after}`, e.note && `note: ${e.note}`];
      return `- ${bits.filter(Boolean).join(" | ")}`;
    }).join("\n");
    const res = await sendMessage(plugin.settings.anthropicApiKey, {
      model: plugin.settings.cardAgentModel,
      max_tokens: 4000,
      system: CONDENSE_PROMPT,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: `<current_note>\n${current || "(empty)"}\n</current_note>\n\n<new_feedback>\n${feedback}\n</new_feedback>` }],
    } as unknown as AgentRequest);
    if (res.stop_reason === "refusal") return;
    const text = res.content.map(b => (b.type === "text" ? b.text : "")).join("").trim();
    if (!text) return;

    const header = STYLE_HEADER;
    const path = stylePath(plugin);
    const existing = plugin.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) await plugin.app.vault.modify(existing, header + text + "\n");
    else await plugin.app.vault.create(path, header + text + "\n");

    const after = await readLog(plugin);
    after.consumed = Math.min(after.entries.length, after.consumed + fresh.length);
    await writeLog(plugin, after);
  } finally {
    condensing = false;
  }
}
