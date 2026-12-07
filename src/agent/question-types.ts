import type { ExerciseType } from "../types/exercises";
import { encodeMC } from "../generators/multiple-choice";
import { encodeTFPair } from "../generators/true-false";
import { encodeList } from "../generators/list";
import { encodeOrderSteps } from "../generators/order-steps";
import { encodeRank } from "../generators/rank";
import { encodeSolveEquation, evaluateFormula, type SolveEquationResult } from "../generators/solve-equation";
import { encodeAssembleEquation } from "../generators/assemble-equation";
import { parseClozeTerms } from "../generators/cloze";

/**
 * The question types the card-writing agent can use. Each one is a tool the
 * agent calls (`make_<tool>`): its description is built from `tests`,
 * `fitsWhen`, `avoidWhen` and the example, its input is `schema` plus the
 * shared `unit`/`tests` fields, and `validate` runs in code before the card is
 * accepted — the agent gets the problems back and fixes them.
 *
 * Adding a type is adding an entry here. The agent's prompt never names types.
 *
 * `encode` produces the stored question/answer, in the same format the review
 * renderers and the authoring form already read.
 */
export interface QuestionType {
  type: ExerciseType;
  /** Tool-name suffix: the agent calls make_<tool>. */
  tool: string;
  tests: string;
  fitsWhen: string;
  avoidWhen: string;
  /** JSON Schema properties of the type's own content (strict: all required). */
  properties: Record<string, unknown>;
  example: { fact: string; content: Record<string, unknown> };
  validate(c: any): string[];
  encode(c: any): { question: string; answer: string };
  /** One line for the capture preview. */
  label(c: any): string;
}

const str = (description: string) => ({ type: "string", description });
const strArray = (description: string) => ({ type: "array", items: { type: "string" }, description });

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether `answer` can be read off `text` — a leak, if text is the prompt. */
const leaks = (text: string, answer: string) => {
  const a = norm(answer);
  return a.length >= 3 && ` ${norm(text)} `.includes(` ${a} `);
};
const blank = (s: unknown) => typeof s !== "string" || !s.trim();
const dupes = (items: string[]) => new Set(items.map(norm)).size !== items.length;

const SEQUENCE_WORDS = /^(first|firstly|then|next|finally|lastly|after (that|this)|afterwards|subsequently|second|third|before (that|this))\b/i;

export const QUESTION_TYPES: QuestionType[] = [
  {
    type: "Q&A",
    tool: "qa",
    tests: "Recalling one specific answer — a name, number, mechanism, structure — to a direct question.",
    fitsWhen: "The unit has one concrete thing worth recalling, and a question can point at it without giving it away.",
    avoidWhen: "The answer would be several separate items (use a list), a paragraph, or a vague qualifier like 'important' or 'widespread'.",
    properties: {
      question: str("The question. Names its subject so it stands on its own."),
      answer: str("The answer: as short as it can be while complete, ideally under 60 characters."),
    },
    example: {
      fact: "Hexokinase phosphorylates glucose to glucose-6-phosphate, trapping it in the cell.",
      content: { question: "Which enzyme phosphorylates glucose on entry to glycolysis?", answer: "Hexokinase" },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.question)) e.push("question is empty");
      if (blank(c.answer)) e.push("answer is empty");
      else if (c.answer.length > 80) e.push(`answer is ${c.answer.length} characters; keep it under 80, or test one part of it`);
      if (!e.length && leaks(c.question, c.answer)) e.push("the question contains the answer");
      return e;
    },
    encode: (c) => ({ question: c.question.trim(), answer: c.answer.trim() }),
    label: (c) => `${c.question} → ${c.answer}`,
  },
  {
    type: "Cloze",
    tool: "cloze",
    tests: "Recalling key terms in the context of the sentence that defines them.",
    fitsWhen: "One sentence carries the fact and one to three terms in it are what's worth remembering.",
    avoidWhen: "A gap could be filled from grammar or common sense alone, or the sentence only makes sense with the gap filled.",
    properties: {
      sentence: str("One sentence with each term to recall wrapped in *asterisks*. Alternates the learner may also give go inside with pipes: *adrenaline|epinephrine*."),
    },
    example: {
      fact: "The citric acid cycle takes place in the mitochondrial matrix.",
      content: { sentence: "The citric acid cycle takes place in the *mitochondrial matrix*." },
    },
    validate(c) {
      if (blank(c.sentence)) return ["sentence is empty"];
      const gaps = parseClozeTerms(c.sentence);
      const e: string[] = [];
      if (gaps.length === 0) e.push("no *gaps*: wrap each term to recall in asterisks");
      if (gaps.length > 3) e.push(`${gaps.length} gaps; use at most 3`);
      if (gaps.some(g => !g.trim())) e.push("a gap is empty");
      const rest = c.sentence.replace(/\*[^*]+\*/g, "").replace(/[\s\p{P}]/gu, "");
      if (gaps.length > 0 && rest.length < 10) e.push("almost the whole sentence is gaps, so nothing cues them");
      return e;
    },
    encode: (c) => ({ question: c.sentence.trim(), answer: "" }),
    label: (c) => c.sentence.replace(/\*([^*|]+)(\|[^*]*)?\*/g, "[$1]"),
  },
  {
    type: "Multiple Choice",
    tool: "multiple_choice",
    tests: "Telling the right answer apart from close alternatives of the same kind.",
    fitsWhen: "The answer belongs to a family of similar things (enzymes, values, categories), so plausible wrong options exist.",
    avoidWhen: "The wrong options would be arbitrary, obviously wrong, or 'all of the above'.",
    properties: {
      question: str("The question stem, naming its subject."),
      options: strArray("3 to 5 options, all the same kind of thing as the answer."),
      correct: { type: "integer", description: "0-based index of the correct option." },
    },
    example: {
      fact: "Pepsin is the main protease of the stomach.",
      content: { question: "Which protease does the stomach mainly secrete?", options: ["Pepsin", "Trypsin", "Chymotrypsin", "Elastase"], correct: 0 },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.question)) e.push("question is empty");
      const opts: string[] = Array.isArray(c.options) ? c.options : [];
      if (opts.length < 3 || opts.length > 5) e.push(`${opts.length} options; give 3 to 5`);
      if (opts.some(o => blank(o))) e.push("an option is empty");
      if (dupes(opts)) e.push("two options are the same");
      if (!Number.isInteger(c.correct) || c.correct < 0 || c.correct >= opts.length) e.push("correct is not the index of an option");
      else if (leaks(c.question, opts[c.correct])) e.push("the question contains the correct option");
      return e;
    },
    encode: (c) => encodeMC({
      question: c.question.trim(),
      options: c.options.map((t: string, i: number) => ({ letter: String.fromCharCode(65 + i), text: t.trim() })),
      correct: String.fromCharCode(65 + c.correct),
    }),
    label: (c) => `${c.question} → ${c.options?.[c.correct] ?? "?"} (of ${c.options?.length ?? 0})`,
  },
  {
    type: "True/False",
    tool: "true_false",
    tests: "Noticing a plausible distortion of a relationship, direction or property.",
    fitsWhen: "The unit states a relationship, direction or property that can be flipped into a believable false version.",
    avoidWhen: "The only way to make it false is to swap in a random wrong name.",
    properties: {
      true_statement: str("The fact, stated plainly."),
      false_statement: str("Almost the same sentence with one plausible distortion that makes it false."),
    },
    example: {
      fact: "Insulin lowers blood glucose.",
      content: { true_statement: "Insulin lowers blood glucose.", false_statement: "Insulin raises blood glucose." },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.true_statement)) e.push("true_statement is empty");
      if (blank(c.false_statement)) e.push("false_statement is empty");
      if (!e.length && norm(c.true_statement) === norm(c.false_statement)) e.push("the two statements are the same");
      return e;
    },
    encode: (c) => encodeTFPair(c.true_statement.trim(), c.false_statement.trim()),
    label: (c) => `True or false: ${c.true_statement} / ${c.false_statement}`,
  },
  {
    type: "List",
    tool: "list",
    tests: "Recalling every member of a set, in any order.",
    fitsWhen: "The unit names a closed set of 2 to 12 items learned as a group (the four humours, the cranial nerves).",
    avoidWhen: "The set is open-ended ('examples include…'), or has one item.",
    properties: {
      prompt: str("The question asking for the set, without naming any item."),
      items: strArray("Every item, each short and standalone."),
    },
    example: {
      fact: "The four humours were blood, phlegm, yellow bile and black bile.",
      content: { prompt: "What were the four humours?", items: ["Blood", "Phlegm", "Yellow bile", "Black bile"] },
    },
    validate(c) {
      const e: string[] = [];
      const items: string[] = Array.isArray(c.items) ? c.items : [];
      if (blank(c.prompt)) e.push("prompt is empty");
      if (items.length < 2 || items.length > 12) e.push(`${items.length} items; give 2 to 12`);
      if (items.some(i => blank(i))) e.push("an item is empty");
      if (dupes(items)) e.push("two items are the same");
      if (!blank(c.prompt)) {
        const leaked = items.filter(i => leaks(c.prompt, i));
        if (leaked.length) e.push(`the prompt names ${leaked.join(", ")}`);
      }
      return e;
    },
    encode: (c) => encodeList({ prompt: c.prompt.trim(), items: c.items.map((i: string) => i.trim()) }),
    label: (c) => `${c.prompt} → ${(c.items ?? []).join(", ")}`,
  },
  {
    type: "Place in Order",
    tool: "order",
    tests: "Knowing the sequence of a process.",
    fitsWhen: "The unit is a process with 3 to 10 discrete steps whose order matters and isn't obvious.",
    avoidWhen: "There are only one or two steps, or the order is self-evident.",
    properties: {
      title: str("Short name of the process."),
      steps: strArray("The steps in the correct order. Each is self-contained and gives no hint of its position."),
    },
    example: {
      fact: "In mitosis the chromosomes condense, line up at the metaphase plate, separate, and the nuclei re-form.",
      content: { title: "Stages of mitosis", steps: ["Prophase", "Metaphase", "Anaphase", "Telophase"] },
    },
    validate(c) {
      const e: string[] = [];
      const steps: string[] = Array.isArray(c.steps) ? c.steps : [];
      if (blank(c.title)) e.push("title is empty");
      if (steps.length < 3 || steps.length > 10) e.push(`${steps.length} steps; give 3 to 10`);
      if (steps.some(s => blank(s))) e.push("a step is empty");
      if (dupes(steps)) e.push("two steps are the same");
      const hinted = steps.filter(s => SEQUENCE_WORDS.test(s.trim()));
      if (hinted.length) e.push(`steps give away their position: ${hinted.join("; ")}`);
      return e;
    },
    encode: (c) => encodeOrderSteps({ title: c.title.trim(), steps: c.steps.map((s: string) => s.trim()) }),
    label: (c) => `${c.title}: ${(c.steps ?? []).join(" → ")}`,
  },
  {
    type: "Rank",
    tool: "rank",
    tests: "Comparing items along one property.",
    fitsWhen: "The unit orders 3 or more comparable items by one property (acidity, radius, stability).",
    avoidWhen: "The order isn't actually established by the material, or the items aren't comparable on one property.",
    properties: {
      property: str("Adjective that fits 'Which is more ___?' (stable, acidic, electronegative)."),
      items: strArray("The items from LEAST to MOST of the property, each a short label."),
    },
    example: {
      fact: "Electronegativity increases from carbon to nitrogen to oxygen to fluorine.",
      content: { property: "electronegative", items: ["Carbon", "Nitrogen", "Oxygen", "Fluorine"] },
    },
    validate(c) {
      const e: string[] = [];
      const items: string[] = Array.isArray(c.items) ? c.items : [];
      if (blank(c.property)) e.push("property is empty");
      if (items.length < 3) e.push(`${items.length} items; a ranking needs at least 3`);
      if (dupes(items)) e.push("two items are the same");
      return e;
    },
    encode: (c) => encodeRank({ property: c.property.trim(), items: c.items.map((i: string) => i.trim()) }),
    label: (c) => `Least to most ${c.property}: ${(c.items ?? []).join(" < ")}`,
  },
  {
    type: "Correct the Mistake",
    tool: "correct_mistake",
    tests: "Spotting and fixing a believable error in a statement.",
    fitsWhen: "The unit has enough structure (a value, a direction, a relationship) that one specific, believable error can be planted.",
    avoidWhen: "The only possible error is swapping in a random word.",
    properties: {
      incorrect: str("The statement with exactly one plausible error. For a wrong number write {correct|min..max}, e.g. {37|30..45}, so the wrong value varies each review."),
      corrected: str("The correct statement, with no placeholders."),
    },
    example: {
      fact: "Normal human body temperature is about 37 °C.",
      content: { incorrect: "Normal human body temperature is about {37|33..41} °C.", corrected: "Normal human body temperature is about 37 °C." },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.incorrect)) e.push("incorrect is empty");
      if (blank(c.corrected)) e.push("corrected is empty");
      if (!e.length && norm(c.incorrect) === norm(c.corrected)) e.push("incorrect has no actual error");
      if (!blank(c.corrected) && /\{[^}]*\|/.test(c.corrected)) e.push("corrected must not contain {…|…} placeholders");
      return e;
    },
    encode: (c) => ({ question: c.incorrect.trim(), answer: c.corrected.trim() }),
    label: (c) => `Fix: ${c.incorrect}`,
  },
  {
    type: "Synonym",
    tool: "alternate_name",
    tests: "Knowing an established alternate name for a term.",
    fitsWhen: "A term in the unit has a genuine, widely used alternate name (adrenaline/epinephrine, Krebs cycle/citric acid cycle).",
    avoidWhen: "The 'alternate' would be a definition or a loose paraphrase.",
    properties: {
      term: str("The term as the learner sees it."),
      alternate: str("Its established alternate name."),
    },
    example: {
      fact: "The Krebs cycle is also called the citric acid cycle.",
      content: { term: "the Krebs cycle", alternate: "citric acid cycle" },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.term)) e.push("term is empty");
      if (blank(c.alternate)) e.push("alternate is empty");
      if (!e.length && norm(c.term) === norm(c.alternate)) e.push("term and alternate are the same");
      return e;
    },
    // Same wording as the authoring form, so the card stays editable there.
    encode: (c) => ({ question: `What is another name for ${c.term.trim()}?`, answer: c.alternate.trim() }),
    label: (c) => `Another name for ${c.term} → ${c.alternate}`,
  },
  {
    type: "Assemble Equation",
    tool: "assemble_equation",
    tests: "Recalling each term of a named equation.",
    fitsWhen: "The unit contains a named equation or formula with at least two distinct terms.",
    avoidWhen: "The relationship is qualitative, or the equation has one term.",
    properties: {
      title: str("The equation's name."),
      equation: str("The equation with every variable or constant wrapped in *asterisks*, e.g. *F* = *m* × *a*."),
    },
    example: {
      fact: "Newton's second law: force equals mass times acceleration.",
      content: { title: "Newton's second law", equation: "*F* = *m* × *a*" },
    },
    validate(c) {
      const e: string[] = [];
      if (blank(c.title)) e.push("title is empty");
      if (blank(c.equation)) e.push("equation is empty");
      else if (parseClozeTerms(c.equation).length < 2) e.push("wrap at least two terms of the equation in *asterisks*");
      return e;
    },
    encode: (c) => encodeAssembleEquation({ title: c.title.trim(), equation: c.equation.trim() }),
    label: (c) => `${c.title}: ${String(c.equation).replace(/\*/g, "")}`,
  },
  {
    type: "Solve Equation",
    tool: "solve_equation",
    tests: "Applying a quantitative relationship to compute a value.",
    fitsWhen: "The unit contains a formula whose variables can take realistic numbers.",
    avoidWhen: "The relationship is qualitative or trivial.",
    properties: {
      problem: str("What to compute, stated directly: no story, and without naming the equation."),
      knowns: {
        type: "array",
        description: "The given variables.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "symbol", "min", "max", "units", "sigfigs"],
          properties: {
            name: str("Human-readable name"),
            symbol: str("Variable symbol used in the formula"),
            min: { type: "number", description: "Lowest realistic value" },
            max: { type: "number", description: "Highest realistic value" },
            units: str("Units"),
            sigfigs: { type: "integer", description: "Significant figures" },
          },
        },
      },
      target: {
        type: "object",
        additionalProperties: false,
        required: ["name", "symbol", "units", "sigfigs"],
        properties: {
          name: str("What to solve for"),
          symbol: str("Its symbol"),
          units: str("Units of the answer"),
          sigfigs: { type: "integer", description: "Significant figures of the answer" },
        },
      },
      formula: str("Expression over the known symbols only that computes the target, e.g. 'm * a'. May use Math.sqrt, Math.pow, Math.log, Math.PI. Not shown to the learner."),
    },
    example: {
      fact: "F = ma.",
      content: {
        problem: "Find the force on the object.",
        knowns: [
          { name: "mass", symbol: "m", min: 1, max: 20, units: "kg", sigfigs: 2 },
          { name: "acceleration", symbol: "a", min: 0.5, max: 10, units: "m/s²", sigfigs: 2 },
        ],
        target: { name: "force", symbol: "F", units: "N", sigfigs: 2 },
        formula: "m * a",
      },
    },
    validate(c: SolveEquationResult) {
      const e: string[] = [];
      if (blank(c.problem)) e.push("problem is empty");
      const knowns = Array.isArray(c.knowns) ? c.knowns : [];
      if (knowns.length === 0) e.push("no knowns");
      for (const k of knowns) if (!(k.min < k.max)) e.push(`${k.symbol}: min must be below max`);
      if (blank(c.formula)) e.push("formula is empty");
      else if (knowns.length > 0) {
        const mid: Record<string, number> = {};
        for (const k of knowns) mid[k.symbol] = (k.min + k.max) / 2;
        let value: number;
        try { value = evaluateFormula(c.formula, mid); } catch (err) { value = NaN; e.push(`formula doesn't evaluate: ${(err as Error).message}`); }
        if (!e.length && !Number.isFinite(value)) e.push("formula gives no finite value for mid-range knowns");
      }
      return e;
    },
    encode: (c) => encodeSolveEquation(c),
    label: (c) => `${c.problem} (${c.target?.symbol ?? "?"} = ${c.formula})`,
  },
  {
    type: "Word",
    tool: "spell_word",
    tests: "Spelling a long technical word segment by segment.",
    fitsWhen: "The unit contains one long, multi-part word worth knowing letter by letter (a systematic chemical name, a long drug or enzyme name).",
    avoidWhen: "No single word is long or segmentable enough to be worth spelling.",
    properties: {
      segments: strArray("The word's meaningful parts in order; joined with nothing between them they reproduce the word exactly."),
      acronym: str("Its common abbreviation (MDMA), or an empty string."),
    },
    example: {
      fact: "MDMA is 3,4-methylenedioxymethamphetamine.",
      content: { segments: ["3,4-", "methylene", "dioxy", "meth", "amphetamine"], acronym: "MDMA" },
    },
    validate(c) {
      const e: string[] = [];
      const segs: string[] = Array.isArray(c.segments) ? c.segments.map((s: string) => s.trim()).filter(Boolean) : [];
      if (segs.length < 3) e.push(`${segs.length} segments; split the word into at least 3`);
      const word = segs.join("");
      if (/\s/.test(word)) e.push("segments join into more than one word");
      if (word.length < 10) e.push("the word is too short to be worth spelling");
      return e;
    },
    // Each segment is a cloze gap with nothing between, as the Word renderer expects.
    encode: (c) => ({ question: c.segments.map((s: string) => `*${s.trim()}*`).join(""), answer: (c.acronym ?? "").trim() }),
    label: (c) => `Spell ${(c.segments ?? []).join("·")}${c.acronym ? ` (${c.acronym})` : ""}`,
  },
];

export const TYPE_BY_TOOL = new Map(QUESTION_TYPES.map(t => [`make_${t.tool}`, t]));
