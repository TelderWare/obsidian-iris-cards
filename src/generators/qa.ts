import { callClaudeTool, getRelay, hasRelay } from "../api/client";
import { jevConfigured } from "../api/jev";
import { jevMarkAnswer, isSure } from "./jev-marking";
import { type MarkResult, marked, markFailed } from "../types/marking";

const JUDGE_PROMPT =
  "You are a flashcard reviewer. Given a question, the correct answer, and the user's answer, judge whether the user's answer is factually correct. Be lenient with phrasing and synonyms, but strict on factual accuracy — a wrong fact is wrong even if it sounds similar. For example, 'the hunt' and 'hunting' are the same concept (correct), but 'Ares' is not 'Artemis' (incorrect).";

const OPEN_JUDGE_PROMPT =
  "You are a flashcard reviewer. The user was given a statement containing a factual mistake and asked to correct it. Judge whether the user's corrected version is factually accurate. There may be multiple valid ways to fix the mistake — accept any correction that produces a true statement. Be lenient with phrasing and synonyms, but strict on factual accuracy.";

const JUDGE_TOOL = {
  name: "judgment",
  description: "Return whether the user's answer is correct.",
  input_schema: {
    type: "object" as const,
    properties: {
      correct: { type: "boolean" as const, description: "Whether the user's answer demonstrates knowledge of the material" },
    },
    required: ["correct"],
  },
};

/**
 * Threshold for the bidirectional NLI vote. A pair is "correct" when at least
 * one direction's entailment exceeds this AND neither direction's contradiction
 * exceeds {@link NLI_CONTRADICTION_GUARD}. Tuned conservatively at 0.5 so the
 * model errs toward the appeal pathway (Claude Opus) rather than auto-marking.
 */
const NLI_ENTAILMENT_THRESHOLD = 0.5;
const NLI_CONTRADICTION_GUARD = 0.5;

export async function markAnswer(
  question: string,
  correctAnswer: string | undefined,
  userAnswer: string,
  apiKey: string,
  model: string,
  opts?: {
    /** Skip the HF NLI shortcut and always use the LLM judge. The audio flow
     *  sets this: NLI thresholds are tuned expecting the typed view's appeal
     *  pathway, which spoken answers don't have — and noisy STT transcripts
     *  fail entailment on phrasing alone. */
    skipNLI?: boolean;
  },
): Promise<MarkResult<boolean>> {
  // Jev first, when it's the chosen marker: it answers in a fraction of a
  // second. A sure verdict stands; an unsure one goes on to the slower judges
  // below when one is set up, else Jev's lean decides. If Jev can't be reached
  // the judges below take over the same way.
  if (jevConfigured() && userAnswer.trim()) {
    const claudeAvailable = !!apiKey || hasRelay();
    try {
      const p = await jevMarkAnswer(question, correctAnswer, userAnswer);
      if (isSure(p) || !claudeAvailable) return marked(p >= 0.5);
    } catch (err) {
      if (!claudeAvailable) return markFailed(err);
      console.warn("iris-cards: Jev marking failed; falling back", err);
    }
  }
  try {
    // When no canonical answer is provided (e.g. Correct the Mistake), skip NLI
    // and go straight to Claude with an open-ended factual-accuracy prompt.
    if (!correctAnswer) {
      const r = await callClaudeTool<{ correct: boolean }>(
        apiKey, model, OPEN_JUDGE_PROMPT,
        `Question: ${question}\nUser's answer: ${userAnswer}`,
        JUDGE_TOOL, 100,
      );
      return marked(r.correct ?? false);
    }

    // Prefer HF cross-encoder NLI when available. Marking is latency-critical
    // (user is waiting after typing an answer) and the task is textbook NLI:
    // does one answer entail the other? We check both directions to be lenient
    // on partial answers and verbose answers alike, but flag any direction that
    // looks like an outright contradiction.
    const relay = getRelay();
    if (!opts?.skipNLI && relay?.isHFConfigured?.() && userAnswer) {
      try {
        const [forward, backward] = await Promise.all([
          relay.nli(userAnswer, correctAnswer, { callerId: "iris-cards:mark" }),
          relay.nli(correctAnswer, userAnswer, { callerId: "iris-cards:mark" }),
        ]);
        const contradiction = Math.max(forward.contradiction, backward.contradiction);
        if (contradiction > NLI_CONTRADICTION_GUARD) return marked(false);
        const entailment = Math.max(forward.entailment, backward.entailment);
        return marked(entailment > NLI_ENTAILMENT_THRESHOLD);
      } catch (err) {
        console.warn("iris-cards: HF NLI marking failed; falling back to Claude", err);
        // fall through to Claude
      }
    }

    const r = await callClaudeTool<{ correct: boolean }>(
      apiKey, model, JUDGE_PROMPT,
      `Question: ${question}\nCorrect answer: ${correctAnswer}\nUser's answer: ${userAnswer}`,
      JUDGE_TOOL, 100,
    );
    return marked(r.correct ?? false);
  } catch (e) {
    // No backend reachable (keys out / network). Report failure rather than
    // letting it surface as a wrong answer.
    return markFailed(e);
  }
}

const APPEAL_PROMPT =
  "You are a flashcard reviewer. The user was asked a question and gave an answer. Judge whether the user's answer is factually correct for the question asked. Be lenient with phrasing, synonyms, and partial answers — if the user clearly knows the material, mark it correct.";

const APPEAL_MODEL = "claude-opus-4-6";

export async function appealAnswer(
  question: string,
  userAnswer: string,
  apiKey: string,
): Promise<boolean> {
  const r = await callClaudeTool<{ correct: boolean }>(
    apiKey, APPEAL_MODEL, APPEAL_PROMPT,
    `Question: ${question}\nUser's answer: ${userAnswer}`,
    JUDGE_TOOL, 100,
  );
  return r.correct ?? false;
}
