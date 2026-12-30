import { callClaudeTool, getRelay, hasRelay } from "../api/client";
import { jevConfigured } from "../api/jev";
import { jevMatchListItems, JEV_SURE } from "./jev-marking";
import { type MarkResult, marked, markFailed } from "../types/marking";

export interface ListResult {
  prompt: string;
  items: string[];
}

/** Encode a List into Q/A storage. Q = prompt, A = JSON array of items. */
export function encodeList(l: ListResult): { question: string; answer: string } {
  return { question: l.prompt, answer: JSON.stringify(l.items) };
}

/** Decode stored List fields. */
export function decodeList(question: string, answer: string): ListResult {
  let items: string[];
  try { items = JSON.parse(answer); } catch { throw new Error("Invalid list JSON"); }
  if (!Array.isArray(items)) throw new Error("List answer is not an array");
  return { prompt: question, items };
}

const NLI_ENTAILMENT_THRESHOLD = 0.5;
const NLI_CONTRADICTION_GUARD = 0.5;

const JUDGE_PROMPT =
  "You are a flashcard reviewer. The user was asked to list items and gave one of their answers. Judge whether it correctly names one of the expected items. Be lenient with phrasing and synonyms but strict on factual accuracy.";

const JUDGE_TOOL = {
  name: "list_judgment",
  description: "Return which expected item the user's answer names.",
  input_schema: {
    type: "object" as const,
    properties: {
      match: {
        type: "number" as const,
        description: "The 0-based index of the expected item the answer correctly names, or -1 if it does not name any expected item.",
      },
    },
    required: ["match"],
  },
};

/**
 * Mark one item of a list answer against the expected items not yet recalled.
 * Returns the index into `expected` it names, or -1 if it names none of them.
 *
 * Only for answers that don't match an item exactly: the card settles those
 * itself, so they are right even when no marking backend is reachable.
 */
export async function markListItem(
  question: string,
  expected: string[],
  userItem: string,
  apiKey: string,
  model: string,
): Promise<MarkResult<number>> {
  if (expected.length === 0 || !userItem) return marked(-1);

  // Jev first, when it's the chosen marker. If it's sure, or no slower judge
  // is set up, its match stands; otherwise the judges below decide.
  if (jevConfigured()) {
    const claudeAvailable = !!apiKey || hasRelay();
    try {
      const [m] = await jevMatchListItems(question, expected, [userItem]);
      if (!claudeAvailable || m.sureness >= 1 - JEV_SURE) return marked(m.match);
    } catch (err) {
      if (!claudeAvailable) return markFailed(err);
      console.warn("iris-cards: Jev list marking failed; falling back", err);
    }
  }

  const relay = getRelay();
  if (relay?.isHFConfigured?.()) {
    try {
      for (let i = 0; i < expected.length; i++) {
        const [forward, backward] = await Promise.all([
          relay.nli(userItem, expected[i], { callerId: "iris-cards:list-mark" }),
          relay.nli(expected[i], userItem, { callerId: "iris-cards:list-mark" }),
        ]);
        if (Math.max(forward.contradiction, backward.contradiction) > NLI_CONTRADICTION_GUARD) continue;
        if (Math.max(forward.entailment, backward.entailment) > NLI_ENTAILMENT_THRESHOLD) return marked(i);
      }
      return marked(-1);
    } catch (err) {
      console.warn("iris-cards: HF NLI list marking failed; falling back to Claude", err);
    }
  }

  try {
    const { match } = await callClaudeTool<{ match: number }>(
      apiKey, model, JUDGE_PROMPT,
      `Question: ${question}\nExpected items: ${JSON.stringify(expected)}\nUser answer: ${JSON.stringify(userItem)}`,
      JUDGE_TOOL, 200,
    );
    return marked(Number.isInteger(match) && match >= 0 && match < expected.length ? match : -1);
  } catch (e) {
    // Report the failure so the card can say so, rather than score it wrong.
    return markFailed(e);
  }
}
