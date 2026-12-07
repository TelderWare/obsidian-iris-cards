import { App, type CachedMetadata, TFile, TFolder, getAllTags, normalizePath } from "obsidian";
import { type QAVariant } from "./types/exercises";
import { parseQABlock, stripQABlock, buildQABlock, dedupeVariants, removeEligibleLine } from "./types/qa-block";
import { encodeGapAlt, decodeGapAlt } from "./types/gap-alternates";
import { isEmptyNote, getStability, getDifficulty, updateStability, updateDifficulty, getDueCards, S_INITIAL, buildLogEntry, appendReviewLog, initialStability, initialDifficulty, retrievability, daysSince, computeNextDue, getParentNoteName } from "./scheduler";
import { normalizeAnswer } from "./utils/text";

/** A note's tags (frontmatter + inline), normalized: no leading '#', deduped, sorted. */
function noteTags(cache: CachedMetadata | null | undefined): string[] {
  const tags = cache ? getAllTags(cache) ?? [] : [];
  return [...new Set(tags.map(t => t.replace(/^#/, "")))].sort();
}

/** Normalize a frontmatter `tags` value (string or array, with or without '#') for comparison. */
function normalizeTagList(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return [...new Set(
    list.filter((t): t is string => typeof t === "string")
      .map(t => t.trim().replace(/^#/, ""))
      .filter(Boolean),
  )].sort();
}

/** Frontmatter keys older versions wrote that nothing reads (see cleanOldCardData). */
const OLD_KEYS = ["box", "Record", "Difficulty"];

/** Whether `aliases` is what the old synonym generator wrote: the fact reads
 * "X is also known as Y", and every alias appears in it. */
function isGeneratedAliases(aliases: unknown, body: string): boolean {
  const list = Array.isArray(aliases) ? aliases : typeof aliases === "string" ? [aliases] : [];
  const text = body.toLowerCase();
  return list.length > 0 && text.includes(" is also known as ")
    && list.every(a => typeof a === "string" && a.trim() !== "" && text.includes(a.trim().toLowerCase()));
}

export class CardStore {
  constructor(private app: App) {}

  /**
   * Mirror parent-note tags onto child cards, so a card's `tags` frontmatter
   * always reflects its parent note's *current* tags (live inheritance, not a
   * copy frozen at creation). Pass `parentName` to sync just one note's
   * children (event-driven); omit it to sweep every card (startup). Only
   * cards whose tags actually differ are written.
   */
  async syncInheritedTags(cardsFolder: string, parentName?: string): Promise<void> {
    const folder = this.app.vault.getAbstractFileByPath(cardsFolder.trim() || "Iris Cards");
    if (!(folder instanceof TFolder)) return;
    const tagCache = new Map<string, string[]>();
    const parentTags = (name: string): string[] => {
      let t = tagCache.get(name);
      if (!t) {
        const f = this.app.metadataCache.getFirstLinkpathDest(name, "");
        t = f ? noteTags(this.app.metadataCache.getFileCache(f)) : [];
        tagCache.set(name, t);
      }
      return t;
    };
    for (const child of folder.children) {
      if (!(child instanceof TFile) || child.extension !== "md") continue;
      const fm = this.app.metadataCache.getFileCache(child)?.frontmatter;
      const parent = getParentNoteName(fm);
      if (!parent || (parentName != null && parent !== parentName)) continue;
      const wanted = parentTags(parent);
      const current = normalizeTagList(fm?.["tags"]);
      if (current.length === wanted.length && current.every((t, i) => t === wanted[i])) continue;
      await this.app.fileManager.processFrontMatter(child, (f) => {
        if (wanted.length > 0) f["tags"] = wanted;
        else delete f["tags"];
      });
    }
  }

  /**
   * Read, mutate, and write back a card's QA variants in one step. Dedupes
   * variants with matching (exerciseType, question) both before and after the
   * updater runs so `findIndex(v => v.question === ...)` lookups in the
   * updater are unambiguous, and any duplicates introduced by appends
   * (e.g., pregen generating a Q&A whose main + alternate collapse to the
   * same canonical form after QC) get merged back down.
   */
  async updateVariants(
    file: TFile,
    updater: (variants: QAVariant[]) => void,
  ): Promise<QAVariant[]> {
    let final: QAVariant[] = [];
    // `process` is a read-modify-write against the file as it is at write time.
    // A plain read followed by a modify writes back a snapshot: anything that
    // landed in between — a version Sync pulled from the phone mid-review — is
    // overwritten without trace, which is how one card ends up with two
    // divergent review histories.
    await this.app.vault.process(file, (content) => {
      const parsed = parseQABlock(content);
      const variants = dedupeVariants(parsed.variants);
      updater(variants);
      final = dedupeVariants(variants);
      return stripQABlock(content).trimEnd() + buildQABlock(final);
    });
    return final;
  }

  /** Sync the all-suspended frontmatter flag with current variant state. */
  async updateSuspendedFlag(file: TFile, variants: QAVariant[]): Promise<void> {
    const hasActive = variants.some(v => !v.suspended);
    if (variants.length > 0 && !hasActive) {
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        fm["all-suspended"] = true;
      });
    } else {
      const cache = this.app.metadataCache.getFileCache(file);
      if (cache?.frontmatter?.["all-suspended"]) {
        await this.app.fileManager.processFrontMatter(file, (fm) => {
          delete fm["all-suspended"];
        });
      }
    }
  }

  /**
   * Create a new card file with body text and metadata from a source note.
   * `group` stamps fact-group membership: a human-readable name, the card's
   * position, and whether it starts out waiting (not reviewable until the
   * user starts it — see getWaitingGroups).
   */
  async createCard(
    cardsFolder: string,
    body: string,
    source?: { file: TFile; contentFile?: TFile; module?: string; date?: string },
    group?: { name: string; order: number; waiting: boolean },
  ): Promise<TFile> {
    await this.ensureFolderExists(cardsFolder);
    const uid = String(Date.now());
    const targetPath = normalizePath(`${cardsFolder}/${uid}.md`);
    const newFile = await this.app.vault.create(targetPath, body);

    await this.app.fileManager.processFrontMatter(newFile, (fm) => {
      fm["stability"] = S_INITIAL;
      if (source?.file) {
        fm["parent-note"] = `[[${source.file.basename}]]`;
        // Card filenames are bare timestamps; mirror the parent note's title so
        // the card reads as something human in the explorer, graph, and links.
        const title = this.parentDisplayTitle(source.file);
        if (title) fm["displayTitle"] = title;
        // Cards inherit the parent note's tags (kept live by syncInheritedTags).
        const tags = noteTags(this.app.metadataCache.getFileCache(source.file));
        if (tags.length > 0) fm["tags"] = tags;
      }
      if (source?.module != null) fm["module"] = source.module;
      if (source?.date != null) fm["date"] = source.date;
      if (source?.contentFile && source.contentFile.path !== source.file.path) {
        fm["content-note"] = `[[${source.contentFile.basename}]]`;
      }
      if (group) {
        fm["group"] = group.name;
        fm["group-order"] = group.order;
        if (group.waiting) fm["waiting"] = true;
      }
    });

    return newFile;
  }

  /**
   * Human-readable title for a card, taken from its parent note. Prefers the
   * note's own `displayTitle`/`title` frontmatter, falling back to the note's
   * basename, then to the raw parent-note name when the note can't be resolved.
   */
  private parentDisplayTitle(parentFile: TFile | null, parentName?: string): string | undefined {
    if (parentFile) {
      const fm = this.app.metadataCache.getFileCache(parentFile)?.frontmatter;
      const dt = fm?.["displayTitle"] ?? fm?.["title"];
      if (typeof dt === "string" && dt.trim()) return dt.trim();
      return parentFile.basename;
    }
    return parentName?.trim() || undefined;
  }

  /**
   * Clear data older versions wrote into card files that nothing reads any
   * more. Runs on every startup, so anything an older copy of the plugin
   * writes on another device is cleared too. Only the leftovers are touched:
   *
   *   - the "Eligible: …" line at the top of the card block;
   *   - `box`, from the removed Leitner scheduler;
   *   - `Record` and `Difficulty` with capitals: per-card review fields that
   *     leaked into the frontmatter (the real keys are lowercase);
   *   - `aliases` written by the old synonym generator, recognised by the
   *     fact reading "X is also known as Y" and every alias appearing in it,
   *     so aliases the learner added themselves stay.
   *
   * Returns the number of files changed.
   */
  async cleanOldCardData(cardsFolder: string): Promise<number> {
    const prefix = (cardsFolder.trim() || "Iris Cards") + "/";
    let changed = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(prefix)) continue;
      const content = await this.app.vault.cachedRead(file);
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const keys = OLD_KEYS.filter(k => fm && k in fm);
      if (fm && "aliases" in fm && isGeneratedAliases(fm["aliases"], parseQABlock(content).body)) keys.push("aliases");
      const hasEligible = content.includes("\n---\nEligible: ");
      if (!hasEligible && keys.length === 0) continue;
      // `process` and `processFrontMatter` edit the file as it is at write
      // time, so a change landing in between (Sync, a review) isn't lost.
      if (hasEligible) await this.app.vault.process(file, removeEligibleLine);
      if (keys.length) await this.app.fileManager.processFrontMatter(file, (f) => { for (const k of keys) delete f[k]; });
      changed++;
    }
    return changed;
  }

  /**
   * One-time backfill: stamp `displayTitle` on legacy cards that predate the
   * field, deriving it from each card's parent note. Skips cards that already
   * have one and cards with no resolvable parent. Returns the number filled.
   */
  async backfillDisplayTitles(cardsFolder: string): Promise<number> {
    const folder = this.app.vault.getAbstractFileByPath(cardsFolder.trim() || "Iris Cards");
    if (!(folder instanceof TFolder)) return 0;
    let filled = 0;
    for (const child of folder.children) {
      if (!(child instanceof TFile) || child.extension !== "md") continue;
      const fm = this.app.metadataCache.getFileCache(child)?.frontmatter;
      const existing = fm?.["displayTitle"];
      if (typeof existing === "string" && existing.trim()) continue;
      const parentName = getParentNoteName(fm);
      if (!parentName) continue;
      const parentFile = this.app.metadataCache.getFirstLinkpathDest(parentName, child.path);
      const title = this.parentDisplayTitle(parentFile, parentName);
      if (!title) continue;
      await this.app.fileManager.processFrontMatter(child, (f) => {
        if (typeof f["displayTitle"] === "string" && f["displayTitle"].trim()) return;
        f["displayTitle"] = title;
      });
      filled++;
    }
    return filled;
  }

  /**
   * Record a review outcome: update frontmatter (stability, last-reviewed)
   * and variant metadata (lastReviewed, acceptedAnswers, recordMs).
   */
  async recordReview(
    file: TFile,
    correct: boolean,
    questionShown?: string,
    userAnswer?: string,
    elapsedMs?: number,
    gapTerm?: string,
    grade?: number,
    cardsFolder?: string,
    desiredRetention?: number,
  ): Promise<void> {
    // Read variant difficulty before updating frontmatter so the stability
    // calculation uses the reviewed variant's difficulty, not the file-level
    // one. For gap-based reviews (cloze, image occlusion) the reviewed gap's
    // own difficulty is even more specific — prefer it when present.
    let variantD: number | undefined;
    if (questionShown) {
      const content = await this.app.vault.cachedRead(file);
      const parsed = parseQABlock(content);
      const v = parsed.variants.find(v => v.question.trim() === questionShown.trim());
      const gapD = v && gapTerm ? v.gapDifficulties?.[gapTerm] : undefined;
      if (gapD != null) variantD = gapD;
      else if (v && v.difficulty != null) variantD = v.difficulty;
    }

    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const reps = (fm["repetitions"] as number | undefined) ?? 0;
      let newS: number;
      let newD: number;
      if (reps === 0) {
        newS = initialStability(correct, grade);
        newD = initialDifficulty(correct, grade);
      } else {
        const S = getStability(fm);
        const D = variantD ?? getDifficulty(fm);
        const R = retrievability(daysSince(fm["last-reviewed"] as string | undefined), S);
        newS = updateStability(S, D, correct, R, grade);
        newD = updateDifficulty(getDifficulty(fm), correct, grade);
      }
      fm["stability"] = newS;
      fm["difficulty"] = newD;
      fm["last-reviewed"] = new Date().toISOString();
      fm["repetitions"] = reps + 1;
      appendReviewLog(fm, buildLogEntry(correct, elapsedMs, grade));

      // Left over from the removed Leitner scheduler.
      delete fm["box"];
      if (cardsFolder) {
        fm["next-due"] = computeNextDue(
          this.app, cardsFolder, newS,
          desiredRetention ?? 0.9, file.path,
          getParentNoteName(fm),
        );
      }
    });

    if (questionShown) {
      await this.updateVariants(file, (variants) => {
        const idx = variants.findIndex(v => v.question.trim() === questionShown.trim());
        if (idx === -1) return;
        const v = variants[idx];
        const newVD = v.difficulty == null || v.lastReviewed == null
          ? initialDifficulty(correct, grade)
          : updateDifficulty(v.difficulty, correct, grade);
        const updated: QAVariant = {
          ...v,
          lastReviewed: new Date().toISOString(),
          difficulty: newVD,
        };

        // Gap-based review: track the reviewed gap's own difficulty so each
        // gap of a cloze schedules like its own memory item.
        if (gapTerm) {
          const prevGD = v.gapDifficulties?.[gapTerm];
          const newGD = prevGD == null
            ? initialDifficulty(correct, grade)
            : updateDifficulty(prevGD, correct, grade);
          updated.gapDifficulties = { ...v.gapDifficulties, [gapTerm]: newGD };
        }

        if (correct && userAnswer) {
          const norm = normalizeAnswer(userAnswer);
          const canonicalNorms = gapTerm
            ? [normalizeAnswer(gapTerm)]
            : [normalizeAnswer(v.answer)];
          const existingNorms = v.acceptedAnswers
            .map(decodeGapAlt)
            .filter(d => gapTerm ? (d.term === gapTerm || d.term === null) : d.term === null)
            .map(d => normalizeAnswer(d.alt));
          if (![...canonicalNorms, ...existingNorms].includes(norm)) {
            const entry = gapTerm ? encodeGapAlt(gapTerm, userAnswer.trim()) : userAnswer.trim();
            updated.acceptedAnswers = [...v.acceptedAnswers, entry];
          }
        }

        if (!correct && userAnswer) {
          const norm = normalizeAnswer(userAnswer);
          const canonicalNorms = gapTerm
            ? [normalizeAnswer(gapTerm)]
            : [normalizeAnswer(v.answer)];
          const acceptedNorms = v.acceptedAnswers
            .map(decodeGapAlt)
            .filter(d => gapTerm ? (d.term === gapTerm || d.term === null) : d.term === null)
            .map(d => normalizeAnswer(d.alt));
          const existingNorms = v.knownIncorrect
            .map(decodeGapAlt)
            .filter(d => gapTerm ? (d.term === gapTerm || d.term === null) : d.term === null)
            .map(d => normalizeAnswer(d.alt));
          if (![...canonicalNorms, ...acceptedNorms, ...existingNorms].includes(norm)) {
            const entry = gapTerm ? encodeGapAlt(gapTerm, userAnswer.trim()) : userAnswer.trim();
            updated.knownIncorrect = [...v.knownIncorrect, entry];
          }
        }

        if (correct && elapsedMs != null && (v.recordMs == null || elapsedMs < v.recordMs)) {
          updated.recordMs = elapsedMs;
        }

        variants[idx] = updated;
      });
    }
  }

  /** Add a user answer as accepted for a variant (used after successful appeal). */
  async addAcceptedAnswer(file: TFile, questionShown: string, userAnswer: string, gapTerm?: string): Promise<void> {
    await this.updateVariants(file, (variants) => {
      const idx = variants.findIndex(v => v.question.trim() === questionShown.trim());
      if (idx === -1) return;
      const v = variants[idx];
      const norm = normalizeAnswer(userAnswer);
      const canonicalNorms = gapTerm
        ? [normalizeAnswer(gapTerm)]
        : [normalizeAnswer(v.answer)];
      const existingNorms = v.acceptedAnswers
        .map(decodeGapAlt)
        .filter(d => gapTerm ? (d.term === gapTerm || d.term === null) : d.term === null)
        .map(d => normalizeAnswer(d.alt));
      // Strip from knownIncorrect — without this, isKnownIncorrect fires on the
      // next review before the local exact-match check, forcing re-appeal forever.
      const knownIncorrect = v.knownIncorrect.filter(entry => {
        const decoded = decodeGapAlt(entry);
        const matchesScope = gapTerm ? (decoded.term === gapTerm || decoded.term === null) : decoded.term === null;
        return !(matchesScope && normalizeAnswer(decoded.alt) === norm);
      });
      const acceptedAnswers = [...canonicalNorms, ...existingNorms].includes(norm)
        ? v.acceptedAnswers
        : [...v.acceptedAnswers, gapTerm ? encodeGapAlt(gapTerm, userAnswer.trim()) : userAnswer.trim()];
      variants[idx] = { ...v, acceptedAnswers, knownIncorrect };
    });
  }

  /** Suspend a specific variant by question text. Returns remaining active variants. */
  async suspendVariant(file: TFile, questionText: string): Promise<QAVariant[]> {
    const variants = await this.updateVariants(file, (variants) => {
      const idx = variants.findIndex(v => v.question.trim() === questionText.trim());
      if (idx !== -1) {
        variants[idx] = { ...variants[idx], suspended: true };
      }
    });
    const remaining = variants.filter(v => !v.suspended);
    if (remaining.length === 0) {
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        fm["all-suspended"] = true;
      });
    }
    return remaining;
  }

  /**
   * Mark a variant as needing a rewrite (the review "Cheated" button). The flag
   * lives on the card so it outlives the session: the rewrite itself needs the
   * LLM, and it should still happen if that call fails or AI is off right now.
   */
  async flagRephrase(file: TFile, questionText: string): Promise<void> {
    await this.updateVariants(file, (variants) => {
      const idx = variants.findIndex(v => v.question.trim() === questionText.trim());
      if (idx !== -1) variants[idx] = { ...variants[idx], rephrase: true };
    });
  }

  /** Strip Q&A blocks from all due cards (cache clear). */
  async stripAllQABlocks(cardsFolder: string): Promise<void> {
    const cards = await getDueCards(this.app, cardsFolder);
    for (const card of cards) {
      const content = await this.app.vault.read(card);
      const stripped = stripQABlock(content);
      if (stripped !== content) {
        await this.app.vault.modify(card, stripped);
      }
    }
  }

  /**
   * Move empty notes (see isEmptyNote) in the cards folder to the trash. One
   * that is open in a tab, or was made in the last minute, is left alone: the
   * card library's New button creates the note and then opens it for typing,
   * and deleting it in between would yank it out from under the user.
   * Returns the trashed notes' names.
   */
  async trashEmptyNotes(cardsFolder: string): Promise<string[]> {
    const folder = this.app.vault.getAbstractFileByPath(cardsFolder.trim() || "Iris Cards");
    if (!(folder instanceof TFolder)) return [];
    const open = new Set<string>();
    this.app.workspace.iterateAllLeaves((leaf) => {
      // getViewState covers tabs restored at startup but not loaded yet,
      // whose view has no file until they're first shown.
      const path = leaf.getViewState().state?.["file"];
      if (typeof path === "string") open.add(path);
    });
    const cutoff = Date.now() - 60_000;
    const trashed: string[] = [];
    for (const child of [...folder.children]) {
      if (!(child instanceof TFile) || child.extension !== "md") continue;
      if (open.has(child.path) || child.stat.ctime > cutoff) continue;
      // No cache yet means not indexed yet, not empty — never guess.
      const cache = this.app.metadataCache.getFileCache(child);
      if (!cache || !isEmptyNote(cache)) continue;
      // The cache can lag a fresh edit; the file itself has the final say.
      const content = await this.app.vault.read(child);
      if (content.replace(/^---[\s\S]*?---/, "").trim()) continue;
      await this.app.fileManager.trashFile(child);
      trashed.push(child.basename);
    }
    return trashed;
  }

  async ensureFolderExists(folderPath: string): Promise<void> {
    if (!folderPath || folderPath === "/") return;
    const existing = this.app.vault.getAbstractFileByPath(folderPath);
    if (existing) return;
    const lastSlash = folderPath.lastIndexOf("/");
    if (lastSlash > 0) {
      await this.ensureFolderExists(folderPath.substring(0, lastSlash));
    }
    await this.app.vault.createFolder(folderPath);
  }
}
