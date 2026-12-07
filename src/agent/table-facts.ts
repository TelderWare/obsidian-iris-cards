import type IrisCardsPlugin from "../main";
import { sendMessage, type AgentRequest } from "./transport";

/**
 * Read a Markdown table as a list of facts. A table packs many claims into a
 * grid whose meaning lives in its headers; each fact here is one of those
 * claims written out as a sentence that stands on its own, so it can be saved
 * as an ordinary card and get its questions from the card writer like any
 * other captured fact.
 */

const PROMPT = `You turn a table from a learner's notes into a list of facts for flashcards.

Each fact is one plain sentence stating one claim the table makes. It must make sense on its own, months later, without the table: name the row's subject and say what the column means ("The Golgi apparatus modifies and packages proteins", not "Golgi: modifies proteins"). Use the headers, units and any context given to get the meaning right.

Usually that is one fact per filled cell that isn't the row's name. Combine cells into one fact only when they mean nothing apart (a value and its unit in separate columns, a start and end date). If the table compares rows, keep each fact about one row; don't write comparisons the table doesn't state.

Skip empty cells, cells like "—", "n/a" or "see above", and header or total rows that aren't claims. Don't add anything the table doesn't say. Write in the language and spelling the table uses. Keep the table's row order.`;

const SCHEMA = {
  type: "object",
  properties: {
    facts: { type: "array", items: { type: "string" } },
  },
  required: ["facts"],
  additionalProperties: false,
};

/** The table's facts, in row order. `context` is the "(Context: …)" line of
 * where the table came from, which often says what the table is about. */
export async function tableToFacts(plugin: IrisCardsPlugin, table: string, context: string): Promise<string[]> {
  const content = (context ? `${context}\n\n` : "") + `<table>\n${table.trim()}\n</table>`;
  const res = await sendMessage(plugin.settings.anthropicApiKey, {
    model: plugin.settings.cardAgentModel,
    max_tokens: 16000,
    system: PROMPT,
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content }],
  } as unknown as AgentRequest, 1);
  if (res.stop_reason === "refusal") throw new Error("Claude declined to read this table.");
  if (res.stop_reason === "max_tokens") throw new Error("The table is too big to read in one go. Try a smaller part of it.");
  const text = res.content.map(b => (b.type === "text" ? b.text : "")).join("");
  const parsed = JSON.parse(text) as { facts?: unknown };
  const facts = Array.isArray(parsed.facts) ? parsed.facts : [];
  return facts.filter((f): f is string => typeof f === "string").map(f => f.trim()).filter(Boolean);
}

const SEPARATOR_CELL = /^:?-+:?$/;

/** Whether the whole selection is one Markdown table: a header line, a
 * separator line of dashes, and at least one row. */
export function isMarkdownTable(text: string): boolean {
  const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 3 || !lines.every(l => l.includes("|"))) return false;
  const sep = lines[1].replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
  return sep.length > 0 && sep.every(c => SEPARATOR_CELL.test(c));
}
