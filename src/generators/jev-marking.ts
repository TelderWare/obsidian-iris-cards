import { jevDecide } from "../api/jev";

/**
 * Marking with Jev, the fast "System One" model. Each function returns Jev's
 * probability rather than a verdict, so the caller can act on confident
 * answers at once and hand uncertain ones to the slower Claude judge.
 */

/** Below this or above 1 − this, Jev's answer is taken as it stands. */
export const JEV_SURE = 0.3;

export const isSure = (p: number) => p <= JEV_SURE || p >= 1 - JEV_SURE;

const SAME_FACT =
  "Does the learner's answer give the same fact as the correct answer? Accept different wording, synonyms, abbreviations, minor misspellings, and answers that are more specific but still right. Reject a different fact, even a similar-sounding one, and answers that are vague or only partly right.";

const FIXED_MISTAKE =
  "The learner was shown a statement containing one factual mistake and asked to correct it. Is the learner's corrected statement factually accurate, with the mistake fixed? Accept any correction that makes it true, in any wording.";

/** Probability that `userAnswer` is right. Without `correctAnswer` (Correct
 * the Mistake), it judges whether the correction is accurate. */
export async function jevMarkAnswer(question: string, correctAnswer: string | undefined, userAnswer: string): Promise<number> {
  const state = correctAnswer
    ? { question, correct_answer: correctAnswer, learner_answer: userAnswer }
    : { statement_with_a_mistake: question, learner_correction: userAnswer };
  const answers = await jevDecide(state, {
    correct: {
      type: "noul",
      instructions: correctAnswer ? SAME_FACT : FIXED_MISTAKE,
      criteria: { true: "The learner's answer is correct.", false: "The learner's answer is wrong, missing, or a different fact." },
    },
  });
  const a = answers.correct;
  if (a?.type !== "noul" || typeof a.noul !== "number") throw new Error("Jev gave no verdict");
  return a.noul;
}

const NONE = "none";

/**
 * Match each learner item to the expected item it names, in one request: a
 * choice question per learner item over the expected items plus "none".
 * Returns, per learner item, the matched index into `expected` (−1 for none)
 * and how sure Jev is. Each expected item is claimed at most once, the surest
 * matches first.
 */
export async function jevMatchListItems(
  question: string,
  expected: string[],
  userItems: string[],
): Promise<{ match: number; sureness: number }[]> {
  const criteria: Record<string, string> = {};
  expected.forEach((e, i) => { criteria[`item_${i}`] = e; });
  criteria[NONE] = "None of the expected items: wrong, too vague, or something else.";
  const questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }> = {};
  userItems.forEach((_, j) => {
    questions[`answer_${j}`] = {
      type: "choice",
      instructions: `Which expected item does learner answer ${j + 1} correctly name? Accept different wording, synonyms and minor misspellings; reject a different item, even a similar-sounding one.`,
      criteria,
    };
  });
  const answers = await jevDecide({ question, expected_items: expected, learner_answers: userItems }, questions);

  const probs = userItems.map((_, j) => {
    const a = answers[`answer_${j}`];
    if (a?.type !== "choice") throw new Error("Jev gave no verdict");
    return a.probabilities;
  });
  const result = userItems.map(() => ({ match: -1, sureness: 1 }));
  const claimed = new Set<number>();
  // Surest learner items pick first, so a confident match isn't taken by a guess.
  const order = userItems.map((_, j) => j).sort((x, y) => topProb(probs[y]) - topProb(probs[x]));
  for (const j of order) {
    let best = -1;
    let bestP = 0;
    expected.forEach((_, i) => {
      const p = probs[j][`item_${i}`] ?? 0;
      if (!claimed.has(i) && p > bestP) { best = i; bestP = p; }
    });
    if (best >= 0 && bestP >= 0.5) {
      claimed.add(best);
      result[j] = { match: best, sureness: bestP };
    } else {
      // Not a match: as sure as the best remaining option is unlikely.
      result[j] = { match: -1, sureness: 1 - bestP };
    }
  }
  return result;
}

const topProb = (p: Record<string, number>) => Math.max(0, ...Object.entries(p).filter(([k]) => k !== NONE).map(([, v]) => v));
