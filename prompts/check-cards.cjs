var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ../../../../Users/mgodd/AppData/Local/Temp/claude/s/013353122698/scratchpad/check-cards.ts
var fs = __toESM(require("fs"));
var path = __toESM(require("path"));

// src/types/exercises.ts
var EXERCISE_TYPES = [
  "Q&A",
  "Multiple Choice",
  "Cloze",
  "True/False",
  "List",
  "Solve Equation",
  "Assemble Equation",
  "Place in Order",
  "Correct the Mistake",
  "Image Occlusion",
  "Synonym",
  "Rank",
  "Word",
  "Pairs",
  "Multi-step",
  "Match"
];

// src/types/gap-alternates.ts
var SEP = " :: ";
function decodeGapAlt(entry) {
  const i = entry.indexOf(SEP);
  if (i === -1) return { term: null, alt: entry };
  return { term: entry.slice(0, i), alt: entry.slice(i + SEP.length) };
}

// src/types/qa-block.ts
function parseQABlock(fullContent) {
  const noFm = fullContent.replace(/^---[\s\S]*?---\n*/, "");
  const sepIdx = noFm.lastIndexOf("\n---\nQ: ");
  const eligibleSepIdx = noFm.lastIndexOf("\n---\nEligible: ");
  const blockStart = eligibleSepIdx !== -1 ? Math.min(eligibleSepIdx, sepIdx === -1 ? Infinity : sepIdx) : sepIdx;
  if (blockStart === -1 || blockStart === Infinity) {
    return { body: noFm.trim(), variants: [] };
  }
  const body = noFm.slice(0, blockStart).trim();
  const lines = noFm.slice(blockStart + 5).split("\n");
  const variants = [];
  let type = "Q&A";
  let q = "";
  let a = "";
  let accepted = [];
  let incorrect = [];
  let reviewed = null;
  let suspended = false;
  let recordMs = null;
  let difficulty = null;
  let gapDifficulties;
  let rephrase = false;
  const exerciseSet = new Set(EXERCISE_TYPES);
  const LEGACY_ALIASES = { "Order Steps": "Place in Order" };
  const NO_ANSWER_TYPES = /* @__PURE__ */ new Set(["Cloze", "True/False", "Word", "Pairs", "Multi-step", "Match"]);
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
      gapDifficulties = void 0;
      rephrase = false;
    } else if (line.startsWith("A: ")) {
      a = line.slice(3).trim();
    } else if (line.startsWith("Type: ")) {
      const val = line.slice(6).trim();
      const mapped = LEGACY_ALIASES[val] ?? val;
      if (exerciseSet.has(mapped)) type = mapped;
    } else if (line.startsWith("Also accepted: ")) {
      accepted = line.slice(15).split(" | ").map((s) => s.trim()).filter(Boolean);
    } else if (line.startsWith("Known incorrect: ")) {
      incorrect = line.slice(17).split(" | ").map((s) => s.trim()).filter(Boolean);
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
      const map = {};
      for (const part of line.slice(16).split(" | ")) {
        const d = decodeGapAlt(part.trim());
        const val = parseFloat(d.alt);
        if (d.term && isFinite(val)) map[d.term] = val;
      }
      if (Object.keys(map).length > 0) gapDifficulties = map;
    } else if (q && !a && line.length > 0) {
      q += "\n" + line;
    }
  }
  pushVariant();
  return { body, variants };
}

// src/generators/multiple-choice.ts
function encodeMC(mc) {
  const opts = mc.options.map((o) => `${o.letter}. ${o.text}`).join("\n");
  return {
    question: `${mc.question}
${opts}`,
    answer: mc.correct
  };
}
function decodeMC(question, answer) {
  const lines = question.split("\n");
  const stem = lines[0];
  const options = [];
  for (const line of lines.slice(1)) {
    const m = line.match(/^([A-Z])\.\s+(.+)$/);
    if (m) options.push({ letter: m[1], text: m[2] });
  }
  return { question: stem, options, correct: answer };
}

// src/generators/true-false.ts
function encodeTFPair(trueStatement, falseStatement) {
  return {
    question: `TRUE: ${trueStatement}
FALSE: ${falseStatement}`,
    answer: ""
  };
}
function decodeTFPair(question) {
  const idx = question.indexOf("\nFALSE: ");
  if (idx === -1 || !question.startsWith("TRUE: ")) return null;
  return { trueStatement: question.slice(6, idx), falseStatement: question.slice(idx + 8) };
}

// ../../../../Users/mgodd/AppData/Local/Temp/claude/s/013353122698/scratchpad/obs.js
var S = new Proxy(class {
}, { get: (t, k) => k === "prototype" ? {} : S });

// src/generators/list.ts
function encodeList(l) {
  return { question: l.prompt, answer: JSON.stringify(l.items) };
}
function decodeList(question, answer) {
  let items;
  try {
    items = JSON.parse(answer);
  } catch {
    throw new Error("Invalid list JSON");
  }
  if (!Array.isArray(items)) throw new Error("List answer is not an array");
  return { prompt: question, items };
}

// src/generators/order-steps.ts
function encodeOrderSteps(os) {
  return { question: os.title, answer: JSON.stringify(os.steps) };
}
function decodeOrderSteps(question, answer) {
  let steps;
  try {
    steps = JSON.parse(answer);
  } catch {
    throw new Error("Invalid order-steps JSON");
  }
  if (!Array.isArray(steps)) throw new Error("Order-steps answer is not an array");
  return { title: question, steps };
}

// src/generators/rank.ts
function encodeRank(r) {
  return { question: r.property, answer: JSON.stringify(r.items) };
}
function decodeRank(question, answer) {
  let items;
  try {
    items = JSON.parse(answer);
  } catch {
    throw new Error("Invalid rank JSON");
  }
  if (!Array.isArray(items)) throw new Error("Rank answer is not an array");
  return { property: question, items };
}

// src/safe-math.ts
var MATH_FUNCS = {
  "Math.sqrt": Math.sqrt,
  "Math.pow": Math.pow,
  "Math.abs": Math.abs,
  "Math.log": Math.log,
  "Math.exp": Math.exp,
  "Math.sin": Math.sin,
  "Math.cos": Math.cos,
  "Math.tan": Math.tan,
  "Math.ceil": Math.ceil,
  "Math.floor": Math.floor,
  "Math.round": Math.round,
  "Math.min": Math.min,
  "Math.max": Math.max
};
var MATH_CONSTS = {
  "Math.PI": Math.PI,
  "Math.E": Math.E,
  "Math.LN2": Math.LN2,
  "Math.LN10": Math.LN10,
  "Math.LOG2E": Math.LOG2E,
  "Math.LOG10E": Math.LOG10E,
  "Math.SQRT2": Math.SQRT2,
  "Math.SQRT1_2": Math.SQRT1_2
};
function tokenize(expr, allowedVars) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    if (/\s/.test(expr[i])) {
      i++;
      continue;
    }
    if (/[\d.]/.test(expr[i])) {
      let num = "";
      while (i < expr.length && /[\d.]/.test(expr[i])) num += expr[i++];
      if (i < expr.length && /[eE]/.test(expr[i])) {
        num += expr[i++];
        if (i < expr.length && /[+-]/.test(expr[i])) num += expr[i++];
        while (i < expr.length && /\d/.test(expr[i])) num += expr[i++];
      }
      tokens.push({ type: "number", value: parseFloat(num) });
      continue;
    }
    if (expr.startsWith("Math.", i)) {
      let end = i + 5;
      while (end < expr.length && /\w/.test(expr[end])) end++;
      const name = expr.slice(i, end);
      if (name in MATH_CONSTS) {
        tokens.push({ type: "number", value: MATH_CONSTS[name] });
        i = end;
        continue;
      }
      if (name in MATH_FUNCS) {
        tokens.push({ type: "ident", value: name });
        i = end;
        continue;
      }
      throw new Error(`Unknown Math member: ${name}`);
    }
    if (/[a-zA-Z_]/.test(expr[i])) {
      let ident = "";
      const start = i;
      while (i < expr.length && /[\w]/.test(expr[i])) ident += expr[i++];
      if (!allowedVars.has(ident)) {
        let found = false;
        for (const v of allowedVars) {
          if (expr.startsWith(v, start)) {
            tokens.push({ type: "ident", value: v });
            i = start + v.length;
            found = true;
            break;
          }
        }
        if (!found) throw new Error(`Unknown variable: ${ident}`);
        continue;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }
    if (expr[i] === "*" && i + 1 < expr.length && expr[i + 1] === "*") {
      tokens.push({ type: "op", value: "**" });
      i += 2;
      continue;
    }
    if ("+-*/%".includes(expr[i])) {
      tokens.push({ type: "op", value: expr[i] });
      i++;
      continue;
    }
    if (expr[i] === "(" || expr[i] === ")") {
      tokens.push({ type: "paren", value: expr[i] });
      i++;
      continue;
    }
    if (expr[i] === ",") {
      tokens.push({ type: "comma", value: "," });
      i++;
      continue;
    }
    throw new Error(`Unexpected character: ${expr[i]}`);
  }
  return tokens;
}
var Parser = class {
  constructor(tokens, vars) {
    this.tokens = tokens;
    this.vars = vars;
    this.pos = 0;
  }
  parse() {
    const result = this.addSub();
    if (this.pos < this.tokens.length) {
      throw new Error("Unexpected token after expression");
    }
    return result;
  }
  peek() {
    return this.tokens[this.pos];
  }
  advance() {
    return this.tokens[this.pos++];
  }
  addSub() {
    let left = this.mulDiv();
    while (this.peek()?.type === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const op = this.advance().value;
      const right = this.mulDiv();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  mulDiv() {
    let left = this.power();
    while (this.peek()?.type === "op" && "*/%".includes(this.peek().value) && this.peek().value !== "**") {
      const op = this.advance().value;
      const right = this.power();
      if (op === "*") left *= right;
      else if (op === "/") left /= right;
      else left %= right;
    }
    return left;
  }
  power() {
    const base = this.unary();
    if (this.peek()?.type === "op" && this.peek().value === "**") {
      this.advance();
      return Math.pow(base, this.power());
    }
    return base;
  }
  unary() {
    if (this.peek()?.type === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const op = this.advance().value;
      return op === "-" ? -this.unary() : this.unary();
    }
    return this.primary();
  }
  primary() {
    const tok = this.peek();
    if (!tok) throw new Error("Unexpected end of expression");
    if (tok.type === "number") {
      this.advance();
      return tok.value;
    }
    if (tok.type === "ident") {
      this.advance();
      if (tok.value in MATH_FUNCS) {
        if (this.peek()?.type !== "paren" || this.peek().value !== "(") {
          throw new Error(`Expected ( after ${tok.value}`);
        }
        this.advance();
        const args2 = [this.addSub()];
        while (this.peek()?.type === "comma") {
          this.advance();
          args2.push(this.addSub());
        }
        if (this.peek()?.type !== "paren" || this.peek().value !== ")") {
          throw new Error(`Expected ) after ${tok.value} arguments`);
        }
        this.advance();
        return MATH_FUNCS[tok.value](...args2);
      }
      if (tok.value in this.vars) return this.vars[tok.value];
      throw new Error(`Unknown identifier: ${tok.value}`);
    }
    if (tok.type === "paren" && tok.value === "(") {
      this.advance();
      const val = this.addSub();
      if (this.peek()?.type !== "paren" || this.peek().value !== ")") {
        throw new Error("Expected )");
      }
      this.advance();
      return val;
    }
    throw new Error(`Unexpected token: ${JSON.stringify(tok)}`);
  }
};
function evaluateFormula(formula, values) {
  if (!formula || !formula.trim()) throw new Error("Empty formula");
  const allowedVars = new Set(Object.keys(values));
  const tokens = tokenize(formula, allowedVars);
  return new Parser(tokens, values).parse();
}

// src/generators/solve-equation.ts
function encodeSolveEquation(se) {
  const { formula, ...display } = se;
  return {
    question: JSON.stringify(display),
    answer: formula
  };
}
function decodeSolveEquation(question, answer) {
  let parsed;
  try {
    parsed = JSON.parse(question);
  } catch {
    throw new Error("Invalid solve-equation JSON");
  }
  const problem = parsed.problem ?? parsed.scenario ?? "";
  const { scenario: _legacy, ...rest } = parsed;
  return { ...rest, problem, formula: answer };
}

// src/generators/assemble-equation.ts
function encodeAssembleEquation(ae) {
  return { question: ae.title, answer: ae.equation };
}

// src/generators/cloze.ts
function splitGap(raw) {
  return raw.split("|").map((s) => s.trim()).filter(Boolean);
}
function parseClozeTerms(sentence) {
  const matches = sentence.match(/\*([^*]+)\*/g);
  if (!matches) return [];
  return matches.map((m) => splitGap(m.slice(1, -1))[0] ?? "");
}

// src/agent/question-types.ts
var str = (description) => ({ type: "string", description });
var strArray = (description) => ({ type: "array", items: { type: "string" }, description });
var norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
var leaks = (text, answer) => {
  const a = norm(answer);
  return a.length >= 3 && ` ${norm(text)} `.includes(` ${a} `);
};
var blank = (s) => typeof s !== "string" || !s.trim();
var dupes = (items) => new Set(items.map(norm)).size !== items.length;
var SEQUENCE_WORDS = /^(first|firstly|then|next|finally|lastly|after (that|this)|afterwards|subsequently|second|third|before (that|this))\b/i;
var QUESTION_TYPES = [
  {
    type: "Q&A",
    tool: "qa",
    tests: "Recalling one specific answer \u2014 a name, number, mechanism, structure \u2014 to a direct question.",
    fitsWhen: "The unit has one concrete thing worth recalling, and a question can point at it without giving it away.",
    avoidWhen: "The answer would be several separate items (use a list), a paragraph, or a vague qualifier like 'important' or 'widespread'.",
    properties: {
      question: str("The question. Names its subject so it stands on its own."),
      answer: str("The answer: as short as it can be while complete, ideally under 60 characters.")
    },
    example: {
      fact: "Hexokinase phosphorylates glucose to glucose-6-phosphate, trapping it in the cell.",
      content: { question: "Which enzyme phosphorylates glucose on entry to glycolysis?", answer: "Hexokinase" }
    },
    validate(c) {
      const e = [];
      if (blank(c.question)) e.push("question is empty");
      if (blank(c.answer)) e.push("answer is empty");
      else if (c.answer.length > 80) e.push(`answer is ${c.answer.length} characters; keep it under 80, or test one part of it`);
      if (!e.length && leaks(c.question, c.answer)) e.push("the question contains the answer");
      return e;
    },
    encode: (c) => ({ question: c.question.trim(), answer: c.answer.trim() }),
    label: (c) => `${c.question} \u2192 ${c.answer}`
  },
  {
    type: "Cloze",
    tool: "cloze",
    tests: "Recalling key terms in the context of the sentence that defines them.",
    fitsWhen: "One sentence carries the fact and one to three terms in it are what's worth remembering.",
    avoidWhen: "A gap could be filled from grammar or common sense alone, or the sentence only makes sense with the gap filled.",
    properties: {
      sentence: str("One sentence with each term to recall wrapped in *asterisks*. Alternates the learner may also give go inside with pipes: *adrenaline|epinephrine*.")
    },
    example: {
      fact: "The citric acid cycle takes place in the mitochondrial matrix.",
      content: { sentence: "The citric acid cycle takes place in the *mitochondrial matrix*." }
    },
    validate(c) {
      if (blank(c.sentence)) return ["sentence is empty"];
      const gaps = parseClozeTerms(c.sentence);
      const e = [];
      if (gaps.length === 0) e.push("no *gaps*: wrap each term to recall in asterisks");
      if (gaps.length > 3) e.push(`${gaps.length} gaps; use at most 3`);
      if (gaps.some((g) => !g.trim())) e.push("a gap is empty");
      const rest = c.sentence.replace(/\*[^*]+\*/g, "").replace(/[\s\p{P}]/gu, "");
      if (gaps.length > 0 && rest.length < 10) e.push("almost the whole sentence is gaps, so nothing cues them");
      return e;
    },
    encode: (c) => ({ question: c.sentence.trim(), answer: "" }),
    label: (c) => c.sentence.replace(/\*([^*|]+)(\|[^*]*)?\*/g, "[$1]")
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
      correct: { type: "integer", description: "0-based index of the correct option." }
    },
    example: {
      fact: "Pepsin is the main protease of the stomach.",
      content: { question: "Which protease does the stomach mainly secrete?", options: ["Pepsin", "Trypsin", "Chymotrypsin", "Elastase"], correct: 0 }
    },
    validate(c) {
      const e = [];
      if (blank(c.question)) e.push("question is empty");
      const opts = Array.isArray(c.options) ? c.options : [];
      if (opts.length < 3 || opts.length > 5) e.push(`${opts.length} options; give 3 to 5`);
      if (opts.some((o) => blank(o))) e.push("an option is empty");
      if (dupes(opts)) e.push("two options are the same");
      if (!Number.isInteger(c.correct) || c.correct < 0 || c.correct >= opts.length) e.push("correct is not the index of an option");
      else if (leaks(c.question, opts[c.correct])) e.push("the question contains the correct option");
      return e;
    },
    encode: (c) => encodeMC({
      question: c.question.trim(),
      options: c.options.map((t, i) => ({ letter: String.fromCharCode(65 + i), text: t.trim() })),
      correct: String.fromCharCode(65 + c.correct)
    }),
    label: (c) => `${c.question} \u2192 ${c.options?.[c.correct] ?? "?"} (of ${c.options?.length ?? 0})`
  },
  {
    type: "True/False",
    tool: "true_false",
    tests: "Noticing a plausible distortion of a relationship, direction or property.",
    fitsWhen: "The unit states a relationship, direction or property that can be flipped into a believable false version.",
    avoidWhen: "The only way to make it false is to swap in a random wrong name.",
    properties: {
      true_statement: str("The fact, stated plainly."),
      false_statement: str("Almost the same sentence with one plausible distortion that makes it false.")
    },
    example: {
      fact: "Insulin lowers blood glucose.",
      content: { true_statement: "Insulin lowers blood glucose.", false_statement: "Insulin raises blood glucose." }
    },
    validate(c) {
      const e = [];
      if (blank(c.true_statement)) e.push("true_statement is empty");
      if (blank(c.false_statement)) e.push("false_statement is empty");
      if (!e.length && norm(c.true_statement) === norm(c.false_statement)) e.push("the two statements are the same");
      return e;
    },
    encode: (c) => encodeTFPair(c.true_statement.trim(), c.false_statement.trim()),
    label: (c) => `True or false: ${c.true_statement} / ${c.false_statement}`
  },
  {
    type: "List",
    tool: "list",
    tests: "Recalling every member of a set, in any order.",
    fitsWhen: "The unit names a closed set of 2 to 12 items learned as a group (the four humours, the cranial nerves).",
    avoidWhen: "The set is open-ended ('examples include\u2026'), or has one item.",
    properties: {
      prompt: str("The question asking for the set, without naming any item."),
      items: strArray("Every item, each short and standalone.")
    },
    example: {
      fact: "The four humours were blood, phlegm, yellow bile and black bile.",
      content: { prompt: "What were the four humours?", items: ["Blood", "Phlegm", "Yellow bile", "Black bile"] }
    },
    validate(c) {
      const e = [];
      const items = Array.isArray(c.items) ? c.items : [];
      if (blank(c.prompt)) e.push("prompt is empty");
      if (items.length < 2 || items.length > 12) e.push(`${items.length} items; give 2 to 12`);
      if (items.some((i) => blank(i))) e.push("an item is empty");
      if (dupes(items)) e.push("two items are the same");
      if (!blank(c.prompt)) {
        const leaked = items.filter((i) => leaks(c.prompt, i));
        if (leaked.length) e.push(`the prompt names ${leaked.join(", ")}`);
      }
      return e;
    },
    encode: (c) => encodeList({ prompt: c.prompt.trim(), items: c.items.map((i) => i.trim()) }),
    label: (c) => `${c.prompt} \u2192 ${(c.items ?? []).join(", ")}`
  },
  {
    type: "Place in Order",
    tool: "order",
    tests: "Knowing the sequence of a process.",
    fitsWhen: "The unit is a process with 3 to 10 discrete steps whose order matters and isn't obvious.",
    avoidWhen: "There are only one or two steps, or the order is self-evident.",
    properties: {
      title: str("Short name of the process."),
      steps: strArray("The steps in the correct order. Each is self-contained and gives no hint of its position.")
    },
    example: {
      fact: "In mitosis the chromosomes condense, line up at the metaphase plate, separate, and the nuclei re-form.",
      content: { title: "Stages of mitosis", steps: ["Prophase", "Metaphase", "Anaphase", "Telophase"] }
    },
    validate(c) {
      const e = [];
      const steps = Array.isArray(c.steps) ? c.steps : [];
      if (blank(c.title)) e.push("title is empty");
      if (steps.length < 3 || steps.length > 10) e.push(`${steps.length} steps; give 3 to 10`);
      if (steps.some((s) => blank(s))) e.push("a step is empty");
      if (dupes(steps)) e.push("two steps are the same");
      const hinted = steps.filter((s) => SEQUENCE_WORDS.test(s.trim()));
      if (hinted.length) e.push(`steps give away their position: ${hinted.join("; ")}`);
      return e;
    },
    encode: (c) => encodeOrderSteps({ title: c.title.trim(), steps: c.steps.map((s) => s.trim()) }),
    label: (c) => `${c.title}: ${(c.steps ?? []).join(" \u2192 ")}`
  },
  {
    type: "Rank",
    tool: "rank",
    tests: "Comparing items along one property.",
    fitsWhen: "The unit orders 3 or more comparable items by one property (acidity, radius, stability).",
    avoidWhen: "The order isn't actually established by the material, or the items aren't comparable on one property.",
    properties: {
      property: str("Adjective that fits 'Which is more ___?' (stable, acidic, electronegative)."),
      items: strArray("The items from LEAST to MOST of the property, each a short label.")
    },
    example: {
      fact: "Electronegativity increases from carbon to nitrogen to oxygen to fluorine.",
      content: { property: "electronegative", items: ["Carbon", "Nitrogen", "Oxygen", "Fluorine"] }
    },
    validate(c) {
      const e = [];
      const items = Array.isArray(c.items) ? c.items : [];
      if (blank(c.property)) e.push("property is empty");
      if (items.length < 3) e.push(`${items.length} items; a ranking needs at least 3`);
      if (dupes(items)) e.push("two items are the same");
      return e;
    },
    encode: (c) => encodeRank({ property: c.property.trim(), items: c.items.map((i) => i.trim()) }),
    label: (c) => `Least to most ${c.property}: ${(c.items ?? []).join(" < ")}`
  },
  {
    type: "Correct the Mistake",
    tool: "correct_mistake",
    tests: "Spotting and fixing a believable error in a statement.",
    fitsWhen: "The unit has enough structure (a value, a direction, a relationship) that one specific, believable error can be planted.",
    avoidWhen: "The only possible error is swapping in a random word.",
    properties: {
      incorrect: str("The statement with exactly one plausible error. For a wrong number write {correct|min..max}, e.g. {37|30..45}, so the wrong value varies each review."),
      corrected: str("The correct statement, with no placeholders.")
    },
    example: {
      fact: "Normal human body temperature is about 37 \xB0C.",
      content: { incorrect: "Normal human body temperature is about {37|33..41} \xB0C.", corrected: "Normal human body temperature is about 37 \xB0C." }
    },
    validate(c) {
      const e = [];
      if (blank(c.incorrect)) e.push("incorrect is empty");
      if (blank(c.corrected)) e.push("corrected is empty");
      if (!e.length && norm(c.incorrect) === norm(c.corrected)) e.push("incorrect has no actual error");
      if (!blank(c.corrected) && /\{[^}]*\|/.test(c.corrected)) e.push("corrected must not contain {\u2026|\u2026} placeholders");
      return e;
    },
    encode: (c) => ({ question: c.incorrect.trim(), answer: c.corrected.trim() }),
    label: (c) => `Fix: ${c.incorrect}`
  },
  {
    type: "Synonym",
    tool: "alternate_name",
    tests: "Knowing an established alternate name for a term.",
    fitsWhen: "A term in the unit has a genuine, widely used alternate name (adrenaline/epinephrine, Krebs cycle/citric acid cycle).",
    avoidWhen: "The 'alternate' would be a definition or a loose paraphrase.",
    properties: {
      term: str("The term as the learner sees it."),
      alternate: str("Its established alternate name.")
    },
    example: {
      fact: "The Krebs cycle is also called the citric acid cycle.",
      content: { term: "the Krebs cycle", alternate: "citric acid cycle" }
    },
    validate(c) {
      const e = [];
      if (blank(c.term)) e.push("term is empty");
      if (blank(c.alternate)) e.push("alternate is empty");
      if (!e.length && norm(c.term) === norm(c.alternate)) e.push("term and alternate are the same");
      return e;
    },
    // Same wording as the authoring form, so the card stays editable there.
    encode: (c) => ({ question: `What is another name for ${c.term.trim()}?`, answer: c.alternate.trim() }),
    label: (c) => `Another name for ${c.term} \u2192 ${c.alternate}`
  },
  {
    type: "Assemble Equation",
    tool: "assemble_equation",
    tests: "Recalling each term of a named equation.",
    fitsWhen: "The unit contains a named equation or formula with at least two distinct terms.",
    avoidWhen: "The relationship is qualitative, or the equation has one term.",
    properties: {
      title: str("The equation's name."),
      equation: str("The equation with every variable or constant wrapped in *asterisks*, e.g. *F* = *m* \xD7 *a*.")
    },
    example: {
      fact: "Newton's second law: force equals mass times acceleration.",
      content: { title: "Newton's second law", equation: "*F* = *m* \xD7 *a*" }
    },
    validate(c) {
      const e = [];
      if (blank(c.title)) e.push("title is empty");
      if (blank(c.equation)) e.push("equation is empty");
      else if (parseClozeTerms(c.equation).length < 2) e.push("wrap at least two terms of the equation in *asterisks*");
      return e;
    },
    encode: (c) => encodeAssembleEquation({ title: c.title.trim(), equation: c.equation.trim() }),
    label: (c) => `${c.title}: ${String(c.equation).replace(/\*/g, "")}`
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
            sigfigs: { type: "integer", description: "Significant figures" }
          }
        }
      },
      target: {
        type: "object",
        additionalProperties: false,
        required: ["name", "symbol", "units", "sigfigs"],
        properties: {
          name: str("What to solve for"),
          symbol: str("Its symbol"),
          units: str("Units of the answer"),
          sigfigs: { type: "integer", description: "Significant figures of the answer" }
        }
      },
      formula: str("Expression over the known symbols only that computes the target, e.g. 'm * a'. May use Math.sqrt, Math.pow, Math.log, Math.PI. Not shown to the learner.")
    },
    example: {
      fact: "F = ma.",
      content: {
        problem: "Find the force on the object.",
        knowns: [
          { name: "mass", symbol: "m", min: 1, max: 20, units: "kg", sigfigs: 2 },
          { name: "acceleration", symbol: "a", min: 0.5, max: 10, units: "m/s\xB2", sigfigs: 2 }
        ],
        target: { name: "force", symbol: "F", units: "N", sigfigs: 2 },
        formula: "m * a"
      }
    },
    validate(c) {
      const e = [];
      if (blank(c.problem)) e.push("problem is empty");
      const knowns = Array.isArray(c.knowns) ? c.knowns : [];
      if (knowns.length === 0) e.push("no knowns");
      for (const k of knowns) if (!(k.min < k.max)) e.push(`${k.symbol}: min must be below max`);
      if (blank(c.formula)) e.push("formula is empty");
      else if (knowns.length > 0) {
        const mid = {};
        for (const k of knowns) mid[k.symbol] = (k.min + k.max) / 2;
        let value;
        try {
          value = evaluateFormula(c.formula, mid);
        } catch (err) {
          value = NaN;
          e.push(`formula doesn't evaluate: ${err.message}`);
        }
        if (!e.length && !Number.isFinite(value)) e.push("formula gives no finite value for mid-range knowns");
      }
      return e;
    },
    encode: (c) => encodeSolveEquation(c),
    label: (c) => `${c.problem} (${c.target?.symbol ?? "?"} = ${c.formula})`
  },
  {
    type: "Word",
    tool: "spell_word",
    tests: "Spelling a long technical word segment by segment.",
    fitsWhen: "The unit contains one long, multi-part word worth knowing letter by letter (a systematic chemical name, a long drug or enzyme name).",
    avoidWhen: "No single word is long or segmentable enough to be worth spelling.",
    properties: {
      segments: strArray("The word's meaningful parts in order; joined with nothing between them they reproduce the word exactly."),
      acronym: str("Its common abbreviation (MDMA), or an empty string.")
    },
    example: {
      fact: "MDMA is 3,4-methylenedioxymethamphetamine.",
      content: { segments: ["3,4-", "methylene", "dioxy", "meth", "amphetamine"], acronym: "MDMA" }
    },
    validate(c) {
      const e = [];
      const segs = Array.isArray(c.segments) ? c.segments.map((s) => s.trim()).filter(Boolean) : [];
      if (segs.length < 3) e.push(`${segs.length} segments; split the word into at least 3`);
      const word = segs.join("");
      if (/\s/.test(word)) e.push("segments join into more than one word");
      if (word.length < 10) e.push("the word is too short to be worth spelling");
      return e;
    },
    // Each segment is a cloze gap with nothing between, as the Word renderer expects.
    encode: (c) => ({ question: c.segments.map((s) => `*${s.trim()}*`).join(""), answer: (c.acronym ?? "").trim() }),
    label: (c) => `Spell ${(c.segments ?? []).join("\xB7")}${c.acronym ? ` (${c.acronym})` : ""}`
  }
];
var TYPE_BY_TOOL = new Map(QUESTION_TYPES.map((t) => [`make_${t.tool}`, t]));

// ../../../../Users/mgodd/AppData/Local/Temp/claude/s/013353122698/scratchpad/check-cards.ts
var BY_TYPE = new Map(QUESTION_TYPES.map((t) => [t.type, t]));
function fields(type, q, a) {
  switch (type) {
    case "Q&A":
      return { question: q, answer: a };
    case "Cloze":
      return { sentence: q };
    case "Multiple Choice": {
      const mc = decodeMC(q, a);
      return { question: mc.question, options: mc.options.map((o) => o.text), correct: mc.options.findIndex((o) => o.letter === mc.correct) };
    }
    case "True/False": {
      const tf = decodeTFPair(q);
      if (!tf) throw new Error('needs "TRUE: \u2026" on one line and "FALSE: \u2026" on the next');
      return { true_statement: tf.trueStatement, false_statement: tf.falseStatement };
    }
    case "List": {
      const l = decodeList(q, a);
      return { prompt: l.prompt, items: l.items };
    }
    case "Place in Order": {
      const o = decodeOrderSteps(q, a);
      return { title: o.title, steps: o.steps };
    }
    case "Rank": {
      const r = decodeRank(q, a);
      return { property: r.property, items: r.items };
    }
    case "Correct the Mistake":
      return { incorrect: q, corrected: a };
    case "Synonym": {
      const m = q.match(/^What is another name for (.+)\?$/);
      if (!m) throw new Error('question must be exactly "What is another name for <term>?"');
      return { term: m[1], alternate: a };
    }
    case "Assemble Equation":
      return { title: q, equation: a };
    case "Solve Equation":
      return decodeSolveEquation(q, a);
    case "Word":
      return { segments: parseClozeTerms(q), acronym: a };
  }
  throw new Error(`"${type}" isn't a type cards can be written as`);
}
var args = process.argv.slice(2);
var folder = args[0] ?? "Cards";
var files = args.length > 1 ? args.slice(1) : fs.readdirSync(folder).filter((f) => f.endsWith(".md")).map((f) => path.join(folder, f)).filter((f) => /^cards-by:/m.test(fs.readFileSync(f, "utf8").split(/\n---\n/)[0]));
var bad = 0;
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  const problems = [];
  if (text.includes("\r")) problems.push("has Windows (CRLF) line endings; use LF");
  if (!/^---\n[\s\S]*?\n---\n/.test(text)) problems.push("frontmatter missing or malformed");
  const parsed = parseQABlock(text);
  const blockStart = text.lastIndexOf("\n---\nQ: ");
  const qLines = blockStart === -1 ? 0 : (text.slice(blockStart).match(/^Q: /gm) ?? []).length;
  if (blockStart === -1) problems.push('no cards: expected a "---" line followed directly by the first "Q:" line');
  if (/^Eligible: /m.test(text)) problems.push('has an "Eligible:" line, which is no longer used; remove it');
  if (parsed.variants.length !== qLines) problems.push(`${qLines} "Q:" lines but only ${parsed.variants.length} card(s) parsed: a card is missing its "A:" line or has a stray line`);
  if (!parsed.body.trim()) problems.push("the fact text above the block is empty");
  for (const v of parsed.variants) {
    const label = `${v.exerciseType} card "${v.question.split("\n")[0].slice(0, 50)}"`;
    const t = BY_TYPE.get(v.exerciseType);
    if (!t) {
      problems.push(`${label}: not a type cards can be written as`);
      continue;
    }
    let c;
    try {
      c = fields(v.exerciseType, v.question, v.answer);
    } catch (e) {
      problems.push(`${label}: ${e.message}`);
      continue;
    }
    const ruleProblems = t.validate(c);
    for (const p of ruleProblems) problems.push(`${label}: ${p}`);
    if (ruleProblems.length) continue;
    try {
      const re = t.encode(c);
      if (re.question !== v.question || re.answer !== v.answer) problems.push(`${label}: not in the exact stored format (expected Q ${JSON.stringify(re.question)}, A ${JSON.stringify(re.answer)})`);
    } catch (e) {
      problems.push(`${label}: ${e.message}`);
    }
  }
  if (problems.length) {
    bad++;
    console.log(`\u2717 ${file}
  - ${problems.join("\n  - ")}`);
  } else console.log(`\u2713 ${file} (${parsed.variants.length} card${parsed.variants.length === 1 ? "" : "s"})`);
}
console.log(`
${files.length} file(s) checked, ${bad} with problems.`);
process.exitCode = bad ? 1 : 0;
