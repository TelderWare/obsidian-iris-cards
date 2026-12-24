# Write the Iris Cards backlog

Run Claude Code from the vault root (`C:\Degree`) and give it everything below the line.

Before you start, close Obsidian, or turn off **AI features** in Iris Cards. Otherwise the plugin's background writer may write cards for the same facts at the same time.

---

You're writing flashcards for my spaced-repetition plugin, Iris Cards. Every card will come up for review many times, so each one has to be worth it. This is a one-off job: write cards for every fact in `Cards/` that doesn't have any yet. Edit the files directly, in the exact format below, then run the checker until it passes.

## 1. Find the facts that need cards

Each `.md` file in `Cards/` is one captured fact. It has YAML frontmatter, then the fact text, which usually starts with a `(Context: Note, Heading, …)` line saying where it came from. Once a fact has cards, a block follows the fact text: a line containing only `---`, then the cards. Each card starts with a `Q: ` line. Some older files also have an `Eligible: …` line straight after the `---`. Ignore it: the plugin no longer uses it and deletes it on its own.

A fact **needs cards** if:
- it has no line starting with `Q: ` after the fact text;
- its frontmatter has no `ai-cards` key and no `waiting: true` (a grouped fact I haven't started yet);
- its text (ignoring the Context line) isn't just an image embed (`![[…]]`).

Leave every other file alone, including any fact you decide not to write cards for (step 5).

If `Card style.md` exists in the vault root, read it first. It holds my standing preferences. Follow them unless they conflict with the rules here.

## 2. For each fact, decide what to test

1. Read the fact. If it's unclear on its own, read the note in its `parent-note` frontmatter link (find the `.md` file with that name anywhere in the vault) around the heading named in the Context line. To avoid duplicating cards, look at other card files with the same `parent-note`.
2. Split the fact into **knowledge units**: the separate claims I could know or not know independently. "Glycolysis makes 2 ATP and 2 NADH in the cytosol" holds three.
3. For each unit worth learning, decide what should cue what: term to meaning, steps to their order, or two similar things to what tells them apart. Then pick the question type below whose description fits. Usually that's one card per unit. Add a second only when it tests a genuinely different direction.
4. Write **at most 3 cards per fact** in total. Prefer fewer, sharper cards to covering everything.
5. Before saving, check each card:
   - Could someone who knows the fact, but hasn't seen my note, answer it?
   - Is exactly one answer right?
   - Does it test the fact rather than my note's wording?
   - Does it name its subject instead of saying "this" or "it"?

   Fix or drop any card that fails.

Stay within what the fact states: don't add facts from outside it. Write in the language and spelling the fact uses (British spelling if the note uses it).

## 3. Question types and their exact format

Each type below gives when to use it, its rules, and an example of exactly how it's stored. Match the stored format character for character: the field labels, the `Type:` line, JSON arrays with double quotes and no spaces after commas, and no `A:` line where the example has none. Leave `Type:` out only for Q&A.

**Q&A**: recalling one specific answer (a name, number, mechanism or structure) to a direct question.
- *Use when* the unit has one concrete thing worth recalling, and a question can point at it without giving it away.
- *Avoid when* the answer would be several separate items (use List), a paragraph, or a vague qualifier like "important".
- *Rules:* the answer is as short as it can be while complete, and under 80 characters. The question must not contain the answer.
```
Q: Which enzyme phosphorylates glucose on entry to glycolysis?
A: Hexokinase
```

**Cloze**: recalling key terms in the context of the sentence that defines them.
- *Use when* one sentence carries the fact, and one to three terms in it are what's worth remembering.
- *Avoid when* a gap could be filled from grammar or common sense alone.
- *Rules:* wrap each term to recall in `*asterisks*`, with 1 to 3 gaps. Put alternates I may also give inside the gap with a pipe: `*adrenaline|epinephrine*`. Enough of the sentence must remain to cue the gaps. There is **no `A:` line**.
```
Q: The citric acid cycle takes place in the *mitochondrial matrix*.
Type: Cloze
```

**Multiple Choice**: telling the right answer apart from close alternatives of the same kind.
- *Use when* the answer belongs to a family of similar things (enzymes, values, categories), so plausible wrong options exist.
- *Avoid when* the wrong options would be arbitrary, obviously wrong, or "all of the above".
- *Rules:* 3 to 5 distinct options, lettered `A.` `B.` `C.` … (a letter, a full stop, a space). The options go on the lines after the stem. `A:` holds the correct option's letter. The stem must not contain the correct option.
```
Q: Which protease does the stomach mainly secrete?
A. Pepsin
B. Trypsin
C. Chymotrypsin
D. Elastase
A: A
Type: Multiple Choice
```

**True/False**: noticing a plausible distortion of a relationship, direction or property.
- *Use when* the unit states something that can be flipped into a believable false version.
- *Avoid when* the only way to make it false is to swap in a random wrong name.
- *Rules:* the true statement goes on the `Q: TRUE: ` line. The false version is almost the same sentence with one plausible distortion, and goes on the next line, starting `FALSE: `. There is **no `A:` line**.
```
Q: TRUE: Insulin lowers blood glucose.
FALSE: Insulin raises blood glucose.
Type: True/False
```

**List**: recalling every member of a set, in any order.
- *Use when* the unit names a closed set of 2 to 12 items learned as a group.
- *Avoid when* the set is open-ended ("examples include…") or has one item.
- *Rules:* `A:` is a JSON array of 2 to 12 distinct items. The prompt must not name any item.
```
Q: What were the four humours?
A: ["Blood","Phlegm","Yellow bile","Black bile"]
Type: List
```

**Place in Order**: knowing the sequence of a process.
- *Use when* the unit is a process with 3 to 10 discrete steps whose order matters and isn't obvious.
- *Avoid when* there are only one or two steps, or the order is self-evident.
- *Rules:* `Q:` is the process's short name. `A:` is a JSON array of 3 to 10 distinct steps in the correct order. No step may start with a word that gives away its position ("First", "Then", "Next", "Finally", "After that"…).
```
Q: Stages of mitosis
A: ["Prophase","Metaphase","Anaphase","Telophase"]
Type: Place in Order
```

**Rank**: comparing items along one property.
- *Use when* the unit orders 3 or more comparable items by one property.
- *Avoid when* the material doesn't actually establish the order.
- *Rules:* `Q:` is an adjective that fits "Which is more ___?". `A:` is a JSON array of at least 3 distinct items, from **least** to **most**.
```
Q: electronegative
A: ["Carbon","Nitrogen","Oxygen","Fluorine"]
Type: Rank
```

**Correct the Mistake**: spotting and fixing a believable error in a statement.
- *Use when* the unit has enough structure (a value, a direction, a relationship) that one specific, believable error can be planted.
- *Avoid when* the only possible error is swapping in a random word.
- *Rules:* `Q:` is the statement with exactly one plausible error. For a wrong number, write `{correct|min..max}` (e.g. `{37|33..41}`) and the plugin picks a different wrong value each review. `A:` is the correct statement, with no placeholders.
```
Q: Normal human body temperature is about {37|33..41} °C.
A: Normal human body temperature is about 37 °C.
Type: Correct the Mistake
```

**Synonym**: knowing an established alternate name for a term.
- *Use when* a term has a genuine, widely used alternate name (adrenaline/epinephrine).
- *Avoid when* the "alternate" would be a definition or a loose paraphrase.
- *Rules:* the question is exactly `What is another name for <term>?`. The term and the alternate must differ.
```
Q: What is another name for the Krebs cycle?
A: citric acid cycle
Type: Synonym
```

**Assemble Equation**: recalling each term of a named equation.
- *Use when* the unit contains a named equation or formula with at least two distinct terms.
- *Rules:* `Q:` is the equation's name. `A:` is the equation with every variable or constant wrapped in `*asterisks*`, at least two of them.
```
Q: Newton's second law
A: *F* = *m* × *a*
Type: Assemble Equation
```

**Solve Equation**: applying a quantitative relationship to compute a value.
- *Use when* the unit contains a formula whose variables can take realistic numbers.
- *Rules:* `Q:` is one line of compact JSON with exactly these keys, in this order:
  - `problem`: what to compute, stated directly, with no story and without naming the equation;
  - `knowns`: each with `name`, `symbol`, `min`, `max`, `units`, `sigfigs`, where `min` < `max` and both are realistic;
  - `target`: with `name`, `symbol`, `units`, `sigfigs`.

  `A:` is a JavaScript expression over the known symbols only that computes the target. It may use `Math.sqrt`, `Math.pow`, `Math.log` and `Math.PI`, and must give a finite value when every known is at the middle of its range.
```
Q: {"problem":"Find the force on the object.","knowns":[{"name":"mass","symbol":"m","min":1,"max":20,"units":"kg","sigfigs":2},{"name":"acceleration","symbol":"a","min":0.5,"max":10,"units":"m/s²","sigfigs":2}],"target":{"name":"force","symbol":"F","units":"N","sigfigs":2}}
A: m * a
Type: Solve Equation
```

**Word**: spelling a long technical word segment by segment.
- *Use when* the unit contains one long, multi-part word worth knowing letter by letter (a systematic chemical name, a long drug or enzyme name).
- *Rules:* `Q:` is the word split into at least 3 meaningful segments, each wrapped in asterisks with nothing between them. Joined, they must reproduce the word exactly, with no spaces and at least 10 characters. `A:` is its common abbreviation. If it has none, leave out the `A:` line.
```
Q: *3,4-**methylene**dioxy**meth**amphetamine*
A: MDMA
Type: Word
```

## 4. Writing the file

Change nothing in the file except the two things below. Keep the frontmatter, fact text, line endings (LF only) and spacing as they are.

1. **Frontmatter:** add the line `cards-by: agent` just before the closing `---`.
2. **Card block:** append it after the fact text. That's one blank line, a line containing only `---`, then the cards straight away (the first `Q:` line comes directly after the `---`), with one blank line between cards. End the file with a single newline. Don't write an `Eligible:` line.

A finished file looks like this:
```
---
stability: 1
parent-note: "[[Chemistry for Biochemists]]"
displayTitle: Chemistry for Biochemists
cards-by: agent
---
(Context: Chemistry for Biochemists, Reactivity and Mechanism)

Lewis base = nucleophile

---
Q: What does a Lewis base act as in a reaction mechanism?
A: A nucleophile
Also accepted: Nucleophile

Q: TRUE: A Lewis base acts as a nucleophile.
FALSE: A Lewis base acts as an electrophile.
Type: True/False
```

`Also accepted: x | y` is optional, and only valid on typed-answer cards (Q&A, Correct the Mistake, Synonym). Use it for other correct answers worded differently. Don't write `Reviewed:`, `Difficulty:`, `Record:` or any other field: the plugin fills those in.

## 5. Facts that hold several units, and facts to skip

**Several units.** If a fact holds more than one unit and you write cards for more than one of them, the first unit's cards go on the fact's own file. Each further unit gets **a new card file of its own**, so the units are scheduled separately. For each new file:

- **Name:** a number, `.md`. Take the original file's number and add 1, 2, 3… until the name isn't taken in `Cards/`.
- **Frontmatter:**
  - `stability: 1`;
  - copy `parent-note`, `displayTitle`, `tags`, `module` and `date` from the original, where present;
  - `split-from: "[[<original file name without .md>]]"`;
  - `cards-by: agent`.
- **Body:** the original's Context line, a blank line, then the unit as one short, self-contained statement.
- **Cards:** then the block as above, holding that unit's cards.

The 3-card limit counts across all of a fact's files.

**Skipping.** If a fact can't sensibly become a card (too vague, an opinion, or only a pointer to something else), write no cards. Add these two lines to its frontmatter instead, and the plugin will leave it alone:
```
ai-cards: declined
ai-declined: "<short reason>"
```

## 6. Check, fix, report

When every fact is done, run this from the vault root:
```
node .obsidian/plugins/obsidian-iris-cards/prompts/check-cards.cjs Cards
```
It parses every file marked `cards-by:` exactly as the plugin will. It reports any card that's malformed, breaks its type's rules, or isn't in the exact stored format. Fix everything it reports and run it again until it says `0 with problems`.

Then give me a short report:
- how many facts you wrote cards for;
- how many cards, by type;
- which facts you split, and into what;
- which facts you skipped, and why.
