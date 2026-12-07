import { EXERCISE_TYPES, type ExerciseType, type QAVariant, type ParsedQA } from "./exercises";
import { encodeGapAlt, decodeGapAlt } from "./gap-alternates";

export function parseQABlock(fullContent: string): ParsedQA {
  const noFm = fullContent.replace(/^---[\s\S]*?---\n*/, "");
  const sepIdx = noFm.lastIndexOf("\n---\nQ: ");
  // Older files start the block with an "Eligible: …" line; it's ignored.
  const eligibleSepIdx = noFm.lastIndexOf("\n---\nEligible: ");
  const blockStart = eligibleSepIdx !== -1 ? Math.min(eligibleSepIdx, sepIdx === -1 ? Infinity : sepIdx) : sepIdx;

  if (blockStart === -1 || blockStart === Infinity) {
    return { body: noFm.trim(), variants: [] };
  }

  const body = noFm.slice(0, blockStart).trim();
  const lines = noFm.slice(blockStart + 5).split("\n"); // skip "\n---\n"

  const variants: QAVariant[] = [];
  let type: ExerciseType = "Q&A";
  let q = "";
  let a = "";
  let accepted: string[] = [];
  let incorrect: string[] = [];
  let reviewed: string | null = null;
  let suspended = false;
  let recordMs: number | null = null;
  let difficulty: number | null = null;
  let gapDifficulties: Record<string, number> | undefined;
  let rephrase = false;

  const exerciseSet = new Set<string>(EXERCISE_TYPES);
  const LEGACY_ALIASES: Record<string, ExerciseType> = { "Order Steps": "Place in Order" };

  // Types whose entire payload lives in Q — no A: line is stored. Cloze encodes
  // gap terms as *stars*; paired True/False holds both statements; Pairs,
  // Multi-step and Match store their sides/steps/pairings as readable
  // `name::`/`Q1::`/`left::` lines in Q.
  const NO_ANSWER_TYPES = new Set<ExerciseType>(["Cloze", "True/False", "Word", "Pairs", "Multi-step", "Match"]);

  const pushVariant = () => {
    if (q && (a || NO_ANSWER_TYPES.has(type))) variants.push({ exerciseType: type, question: q, answer: a, acceptedAnswers: accepted, knownIncorrect: incorrect, lastReviewed: reviewed, suspended, recordMs, difficulty, gapDifficulties, rephrase });
  };

  for (const line of lines) {
    if (line.startsWith("Eligible: ")) {
      continue;
    } else if (line.startsWith("Q: ")) {
      pushVariant();
      q = line.slice(3).trim();
      a = "";
      type = "Q&A";
      accepted = [];
      incorrect = [];
      reviewed = null;
      suspended = false;
      recordMs = null;
      difficulty = null;
      gapDifficulties = undefined;
      rephrase = false;
    } else if (line.startsWith("A: ")) {
      a = line.slice(3).trim();
    } else if (line.startsWith("Type: ")) {
      const val = line.slice(6).trim();
      const mapped = LEGACY_ALIASES[val] ?? val;
      if (exerciseSet.has(mapped)) type = mapped as ExerciseType;
    } else if (line.startsWith("Also accepted: ")) {
      accepted = line.slice(15).split(" | ").map(s => s.trim()).filter(Boolean);
    } else if (line.startsWith("Known incorrect: ")) {
      incorrect = line.slice(17).split(" | ").map(s => s.trim()).filter(Boolean);
    } else if (line.startsWith("Reviewed: ")) {
      reviewed = line.slice(10).trim() || null;
    } else if (line.startsWith("Suspended: ")) {
      suspended = line.slice(11).trim() === "true";
    } else if (line.startsWith("Rephrase: ")) {
      rephrase = line.slice(10).trim() === "true";
    } else if (line.startsWith("Record: ")) {
      const val = parseInt(line.slice(8).trim(), 10);
      if (!isNaN(val)) recordMs = val;
    } else if (line.startsWith("Difficulty: ")) {
      const val = parseFloat(line.slice(12).trim());
      if (!isNaN(val)) difficulty = val;
    } else if (line.startsWith("Gap difficulty: ")) {
      const map: Record<string, number> = {};
      for (const part of line.slice(16).split(" | ")) {
        const d = decodeGapAlt(part.trim());
        const val = parseFloat(d.alt);
        if (d.term && isFinite(val)) map[d.term] = val;
      }
      if (Object.keys(map).length > 0) gapDifficulties = map;
    } else if (q && !a && line.length > 0) {
      // Continuation of a multi-line question (e.g. MC options)
      q += "\n" + line;
    }
  }
  pushVariant();

  return { body, variants };
}

/**
 * Merge variants with the same (exerciseType, question) into one.
 * Chosen when the QC pass collapses a Q&A main + alternate to identical strings,
 * or when two generations happen to yield the same canonical form. Preserves
 * the more-reviewed variant's state and unions acceptedAnswers so no user data
 * is lost.
 */
export function dedupeVariants(variants: QAVariant[]): QAVariant[] {
  const seen = new Map<string, QAVariant>();
  const order: string[] = [];
  for (const v of variants) {
    const key = `${v.exerciseType}|${v.question}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, v);
      order.push(key);
    } else {
      seen.set(key, mergeVariants(existing, v));
    }
  }
  return order.map(k => seen.get(k)!);
}

function mergeVariants(a: QAVariant, b: QAVariant): QAVariant {
  // Primary = more recently reviewed; null < any date
  const primary = (a.lastReviewed ?? "") >= (b.lastReviewed ?? "") ? a : b;
  const secondary = primary === a ? b : a;
  const acceptedAnswers = Array.from(new Set([...primary.acceptedAnswers, ...secondary.acceptedAnswers]));
  const knownIncorrect = Array.from(new Set([...primary.knownIncorrect, ...secondary.knownIncorrect]));
  const recordMs = primary.recordMs != null && secondary.recordMs != null
    ? Math.min(primary.recordMs, secondary.recordMs)
    : primary.recordMs ?? secondary.recordMs;
  const gapDifficulties = primary.gapDifficulties || secondary.gapDifficulties
    ? { ...secondary.gapDifficulties, ...primary.gapDifficulties }
    : undefined;
  return {
    exerciseType: primary.exerciseType,
    question: primary.question,
    answer: primary.answer,
    acceptedAnswers,
    knownIncorrect,
    lastReviewed: primary.lastReviewed,
    suspended: primary.suspended || secondary.suspended,
    recordMs,
    difficulty: primary.difficulty ?? secondary.difficulty,
    gapDifficulties,
    rephrase: primary.rephrase || secondary.rephrase,
  };
}

export function buildQABlock(variants: QAVariant[]): string {
  if (variants.length === 0) return "";
  const entries = variants.map(v => {
    // Cloze has no separate answer — the *starred* gap terms in Q are the answers.
    // Paired True/False, Pairs, and Multi-step keep their whole payload in Q
    // (as readable multi-line encodings).
    const omitAnswer = v.exerciseType === "Cloze"
      || v.exerciseType === "Pairs"
      || v.exerciseType === "Multi-step"
      || v.exerciseType === "Match"
      || ((v.exerciseType === "True/False" || v.exerciseType === "Word") && !v.answer);
    let entry = omitAnswer
      ? `Q: ${v.question}`
      : `Q: ${v.question}\nA: ${v.answer}`;
    if (v.exerciseType !== "Q&A") {
      entry += `\nType: ${v.exerciseType}`;
    }
    if (v.acceptedAnswers.length > 0) {
      entry += `\nAlso accepted: ${v.acceptedAnswers.join(" | ")}`;
    }
    if (v.knownIncorrect.length > 0) {
      entry += `\nKnown incorrect: ${v.knownIncorrect.join(" | ")}`;
    }
    if (v.lastReviewed) {
      entry += `\nReviewed: ${v.lastReviewed}`;
    }
    if (v.suspended) {
      entry += `\nSuspended: true`;
    }
    if (v.rephrase) {
      entry += `\nRephrase: true`;
    }
    if (v.recordMs != null) {
      entry += `\nRecord: ${v.recordMs}`;
    }
    if (v.difficulty != null) {
      entry += `\nDifficulty: ${v.difficulty}`;
    }
    if (v.gapDifficulties && Object.keys(v.gapDifficulties).length > 0) {
      const parts = Object.entries(v.gapDifficulties)
        .map(([term, d]) => encodeGapAlt(term, String(Math.round(d * 100) / 100)));
      entry += `\nGap difficulty: ${parts.join(" | ")}`;
    }
    return entry;
  });
  return "\n\n---\n" + entries.join("\n\n") + "\n";
}

/**
 * The file without its old "Eligible: …" line (and the blank line after it),
 * or the same string when it has none. Only that line is cut: the cards are
 * left exactly as written. A block that held nothing else goes entirely.
 */
export function removeEligibleLine(content: string): string {
  const idx = content.lastIndexOf("\n---\nEligible: ");
  if (idx === -1) return content;
  const lineStart = idx + 5;
  let lineEnd = content.indexOf("\n", lineStart);
  lineEnd = lineEnd === -1 ? content.length : lineEnd + 1;
  if (content.startsWith("\n", lineEnd)) lineEnd++;
  const rest = content.slice(lineEnd);
  if (!rest.trim()) return content.slice(0, idx).trimEnd() + "\n";
  return content.slice(0, lineStart) + rest;
}

export function stripQABlock(fullContent: string): string {
  // Strip frontmatter before searching so we don't accidentally match inside it
  const fmMatch = fullContent.match(/^---[\s\S]*?---\n*/);
  const fmLength = fmMatch ? fmMatch[0].length : 0;
  const body = fullContent.slice(fmLength);
  const qIdx = body.lastIndexOf("\n---\nQ: ");
  const eIdx = body.lastIndexOf("\n---\nEligible: ");
  const idx = eIdx !== -1 ? Math.min(eIdx, qIdx === -1 ? Infinity : qIdx) : qIdx;
  if (idx === -1 || idx === Infinity) return fullContent;
  return fullContent.slice(0, fmLength + idx);
}
