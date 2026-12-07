import type Anthropic from "@anthropic-ai/sdk";
import type { QAVariant } from "../types/exercises";
import { QUESTION_TYPES, TYPE_BY_TOOL, type QuestionType } from "./question-types";
import { sendMessage, type AgentRequest } from "./transport";

/**
 * The card-writing agent: given one captured fact, it writes the few cards
 * that best make it recallable, using the question types in question-types.ts
 * as its tools — or declines when the fact can't sensibly be a card.
 *
 * It runs a plain tool loop on the Messages API. Context it may want (the note
 * the fact came from, cards already made from that note) is fetched through
 * tools, so a self-contained fact costs nothing extra. Hard rules live in each
 * type's validator, which answers a make_* call with the problems found; the
 * judgement calls live in the prompt.
 */

export type AgentMode = "capture" | "backlog" | "repair";

export interface AgentInput {
  /** The fact as stored on the card, "(Context: …)" line included. */
  fact: string;
  mode: AgentMode;
  apiKey: string;
  model: string;
  /** The learner's standing preferences (Card style.md). */
  styleNotes: string;
  maxCards?: number;
  /** "Try again with a note…" — and what the last attempt made, so it changes course. */
  retry?: { note: string; previous: string[] };
  /** Repair: the card being replaced and why. */
  repair?: { label: string; type: string; reason: string };
  readSource: () => Promise<string>;
  listCards: () => Promise<string[]>;
  onProgress?: (text: string) => void;
  relayPriority?: number;
}

export interface AgentCard {
  id: string;
  questionType: QuestionType;
  /** The self-contained statement this card tests; cards with the same unit
   * belong on the same card file. */
  unit: string;
  /** One line: what the card checks. Shown in the preview. */
  tests: string;
  label: string;
  variant: QAVariant;
}

export type AgentResult =
  | { kind: "cards"; cards: AgentCard[] }
  | { kind: "declined"; reason: string };

const MAX_TURNS = 8;

const SYSTEM_PROMPT = `You write flashcards for one learner, one captured fact at a time. The learner reviews them with spaced repetition, so every card will be seen many times: each one must earn that.

How to work:
1. Read the fact. It may start with "(Context: Note, Heading, …)", which says where it came from. If the fact is unclear on its own, call read_source for the surrounding note; call list_cards to see what already exists from that note when overlap seems likely. Skip both when the fact is self-contained.
2. Split the fact into knowledge units: the separate claims a learner could know or not know independently. "Glycolysis makes 2 ATP and 2 NADH in the cytosol" holds three.
3. For each unit worth learning, decide what should cue what: term to meaning, steps to their order, two similar things to what tells them apart. Then pick the question type whose description matches. Usually one card per unit; a second only when it tests a genuinely different direction.
4. Make each card with its make_* tool. Write "unit" as a short self-contained statement of the claim; cards for the same unit use exactly the same unit text. Write "tests" as one plain sentence saying what the card checks. If the tool reports problems, fix them and call it again; drop_card withdraws a card.
5. Before finishing, check each card: could someone who knows the fact, but hasn't seen the note, answer it? Is exactly one answer right? Does it test the fact rather than the note's wording? Does it name its subject instead of saying "this" or "it"? Drop or remake any card that fails.
6. Call finish. If the fact can't sensibly become a card (too vague, an opinion, only a pointer to something else), call decline with a short reason instead.

Prefer fewer, sharper cards to coverage. Stay within what the fact states: don't add facts from outside it. Write in the language and spelling the fact uses.`;

const STYLE_HEADER = "The learner's standing preferences, from their past edits and notes. Follow them unless they conflict with the rules above:\n";

const noInput = { type: "object" as const, properties: {}, required: [] as string[], additionalProperties: false };

function buildTools(): Anthropic.Beta.BetaTool[] {
  const typeTools: Anthropic.Beta.BetaTool[] = QUESTION_TYPES.map(t => ({
    name: `make_${t.tool}`,
    description: `${t.type} card. Tests: ${t.tests}\nUse when: ${t.fitsWhen}\nAvoid when: ${t.avoidWhen}\nExample, for "${t.example.fact}": ${JSON.stringify(t.example.content)}`,
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["unit", "tests", ...Object.keys(t.properties)],
      properties: {
        unit: { type: "string", description: "The self-contained claim this card tests." },
        tests: { type: "string", description: "One sentence: what this card checks." },
        ...t.properties,
      },
    },
  }));
  return [
    { name: "read_source", description: "The section of the note the fact was captured from.", strict: true, input_schema: noInput },
    { name: "list_cards", description: "Questions already made from the same note.", strict: true, input_schema: noInput },
    ...typeTools,
    {
      name: "drop_card",
      description: "Withdraw a card you made.",
      strict: true,
      input_schema: {
        type: "object", additionalProperties: false, required: ["id", "reason"],
        properties: { id: { type: "string" }, reason: { type: "string" } },
      },
    },
    {
      name: "decline",
      description: "Make no cards: the fact can't sensibly be tested. Withdraws any cards made so far.",
      strict: true,
      input_schema: {
        type: "object", additionalProperties: false, required: ["reason"],
        properties: { reason: { type: "string", description: "Short reason, shown to the learner." } },
      },
    },
    { name: "finish", description: "Done: the cards made so far are the result.", strict: true, input_schema: noInput },
  ];
}

// Built once: a stable tool list keeps the cached prefix stable.
const TOOLS = buildTools();

function firstMessage(input: AgentInput, maxCards: number): string {
  const parts = [`<fact>\n${input.fact.trim()}\n</fact>`];
  if (input.mode === "repair" && input.repair) {
    parts.push(
      `This fact already has a card that needs replacing:\n<card type="${input.repair.type}">${input.repair.label}</card>\n` +
      `Why: ${input.repair.reason}\nWrite ONE replacement that tests the same unit from a genuinely different angle, with different wording and a different cue. It may use a different question type. Then finish.`,
    );
  } else {
    parts.push(`Make at most ${maxCards} cards.`);
  }
  if (input.retry) {
    parts.push(
      `The learner rejected your last attempt:\n${input.retry.previous.map(p => `- ${p}`).join("\n")}\n` +
      `Their note: <note>${input.retry.note}</note>\nTake the note into account.`,
    );
  }
  return parts.join("\n\n");
}

const toolResult = (id: string, content: string, isError = false): Anthropic.Beta.BetaToolResultBlockParam =>
  ({ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

function makeVariant(t: QuestionType, content: unknown): QAVariant {
  const { question, answer } = t.encode(content);
  return {
    exerciseType: t.type,
    question, answer,
    acceptedAnswers: [], knownIncorrect: [],
    lastReviewed: null, suspended: false, recordMs: null, difficulty: null,
  };
}

export async function runCardAgent(input: AgentInput): Promise<AgentResult> {
  const maxCards = input.mode === "repair" ? 1 : (input.maxCards ?? 3);
  const system: Anthropic.Beta.BetaTextBlockParam[] = [{ type: "text", text: SYSTEM_PROMPT }];
  if (input.styleNotes.trim()) system.push({ type: "text", text: STYLE_HEADER + input.styleNotes.trim() });

  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: firstMessage(input, maxCards) }];
  const cards = new Map<string, AgentCard>();
  let nextId = 1;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const body = {
      model: input.model,
      max_tokens: 16000,
      system,
      tools: TOOLS,
      tool_choice: { type: "auto" },
      thinking: { type: "adaptive" },
      output_config: { effort: input.mode === "repair" ? "medium" : "low" },
      // Caches everything up to the newest message, so each turn re-reads the
      // tools, prompt and earlier turns from cache.
      cache_control: { type: "ephemeral" },
      messages,
    } as unknown as AgentRequest;
    const res = await sendMessage(input.apiKey, body, input.relayPriority);

    if (res.stop_reason === "refusal") throw new Error("Claude declined to write cards for this fact.");
    // Whole content back, thinking blocks included, so the next turn continues
    // the same reasoning.
    messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });

    const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (calls.length === 0) break; // ended without finish: keep what's made

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    let done = false;
    for (const call of calls) {
      const args = (call.input ?? {}) as Record<string, any>;
      if (call.name === "finish") { done = true; results.push(toolResult(call.id, "ok")); continue; }
      if (call.name === "decline") return { kind: "declined", reason: String(args.reason ?? "") };
      if (call.name === "read_source") {
        input.onProgress?.("Reading the note…");
        results.push(toolResult(call.id, (await input.readSource()) || "(No source note.)"));
        continue;
      }
      if (call.name === "list_cards") {
        const existing = await input.listCards();
        results.push(toolResult(call.id, existing.length ? existing.map(q => `- ${q}`).join("\n") : "(None yet.)"));
        continue;
      }
      if (call.name === "drop_card") {
        const ok = cards.delete(String(args.id));
        results.push(toolResult(call.id, ok ? "dropped" : `no card ${args.id}`, !ok));
        continue;
      }
      const t = TYPE_BY_TOOL.get(call.name);
      if (!t) { results.push(toolResult(call.id, `unknown tool ${call.name}`, true)); continue; }
      if (cards.size >= maxCards) {
        results.push(toolResult(call.id, `Already ${cards.size} card${cards.size === 1 ? "" : "s"}, the limit. Drop one first, or finish.`, true));
        continue;
      }
      const { unit, tests, ...content } = args;
      const problems = [...(blankStr(unit) ? ["unit is empty"] : []), ...(blankStr(tests) ? ["tests is empty"] : []), ...t.validate(content)];
      if (problems.length) {
        results.push(toolResult(call.id, `Not made. Fix: ${problems.join("; ")}.`, true));
        continue;
      }
      const id = `c${nextId++}`;
      cards.set(id, {
        id, questionType: t, unit: String(unit).trim(), tests: String(tests).trim(),
        label: t.label(content), variant: makeVariant(t, content),
      });
      input.onProgress?.(`Writing cards… ${cards.size}`);
      results.push(toolResult(call.id, JSON.stringify({ ok: true, id })));
    }
    // Finishing alongside a card that was turned down would lose that card
    // silently: hand the problems back and let it fix or drop them first.
    const failed = results.some(r => r.is_error);
    if (done && !failed) break;
    if (done) {
      const finish = results.find(r => r.content === "ok");
      if (finish) finish.content = "Not finished: some cards above weren't made. Fix or drop them, then finish.";
    }
    messages.push({ role: "user", content: results });
  }

  return { kind: "cards", cards: [...cards.values()] };
}

const blankStr = (s: unknown) => typeof s !== "string" || !s.trim();
