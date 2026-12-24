import { TFile } from "obsidian";
import { type QAVariant } from "../types/exercises";
import { parseQABlock } from "../types/qa-block";
import { factImagePath } from "../types/image-occlusion";
import { aiEnabled } from "../ai";
import { getDueCards } from "../scheduler";
import { writeCardsFor, parentNoteOf } from "../agent/run";
import { saveAgentCards, contextLineOf, AI_CARDS_KEY } from "../agent/save-cards";
import { QUESTION_TYPES } from "../agent/question-types";
import { recordFeedback } from "../agent/style";
import type IrisCardsPlugin from "../main";

interface PregenEntry {
  card: TFile;
  priority: number;
  resolve: (v: QAVariant[]) => void;
}

/** Types the card writer can write. Hand-authored types (Multi-sided, Match,
 * Multi-step, Image Occlusion) are never rewritten by it. */
const WRITABLE_TYPES: ReadonlySet<string> = new Set(QUESTION_TYPES.map(t => t.type));

/**
 * Background card writing. A fact with no cards yet (captured without AI
 * waiting on it, from a list, or saved when the writer failed) gets its cards
 * from the card writer in backlog mode when it's queued — at startup for due
 * cards, or just ahead of it in review. A fact that already has cards is left
 * as it is: the writer makes a fact's cards once, and a card stops working
 * only through the review's "Too easy" button, which sends it to repair.
 *
 * The queue keeps the review's contract: qaCache holds a promise of each
 * queued card's variants, resolved when its cards are written (or with what it
 * had, on failure).
 */
export class PregenManager {
  private pregenQueue: PregenEntry[] = [];
  private pregenQueued = new Set<string>();
  private pregenRunning = 0;
  /** Rewrites in progress, by card path and question. */
  private rephrasing = new Map<string, Promise<boolean>>();
  private readonly PREGEN_CONCURRENCY = 3;

  constructor(private plugin: IrisCardsPlugin) {}

  enqueuePregen(card: TFile, priority: number): void {
    if (this.plugin.qaCache.has(card.path)) return;
    if (this.pregenQueued.has(card.path)) {
      const existing = this.pregenQueue.findIndex(e => e.card.path === card.path);
      if (existing === -1 || this.pregenQueue[existing].priority >= priority) return;
      const [entry] = this.pregenQueue.splice(existing, 1);
      entry.priority = priority;
      const idx = this.pregenQueue.findIndex(e => e.priority < priority);
      if (idx === -1) this.pregenQueue.push(entry);
      else this.pregenQueue.splice(idx, 0, entry);
      return;
    }
    let resolve!: (v: QAVariant[]) => void;
    const promise = new Promise<QAVariant[]>((res) => { resolve = res; });
    this.plugin.qaCache.set(card.path, promise);
    this.pregenQueued.add(card.path);
    const entry: PregenEntry = { card, priority, resolve };
    const idx = this.pregenQueue.findIndex(e => e.priority < priority);
    if (idx === -1) {
      this.pregenQueue.push(entry);
    } else {
      this.pregenQueue.splice(idx, 0, entry);
    }
  }

  async pregenerateAll(): Promise<void> {
    if (!aiEnabled(this.plugin)) return;
    const apiKey = this.plugin.settings.anthropicApiKey;
    const cards = await getDueCards(this.plugin.app, this.plugin.settings.cardsFolder, 0, undefined, this.plugin.settings.desiredRetention);
    for (const card of cards) {
      this.enqueuePregen(card, 0);
    }
    this.drainPregenQueue(apiKey);
  }

  /**
   * Why a variant flagged by the review's "Too easy" button is being rewritten.
   */
  private static readonly REPHRASE_REASON =
    "The learner found this too easy: they got it from the way it is worded, or by reflex, without having to recall the fact. The replacement must take more recall, and must not hint at its answer.";

  /**
   * Replace one variant with a card the writer makes in repair mode: the same
   * knowledge unit from a different angle, possibly as a different type. The
   * variant's schedule is kept; everything bound to the old wording is reset.
   * Hand-authored types are left flagged for their author.
   *
   * Returns whether the card actually changed. A second request for the same
   * question joins the one already running: a card marked too easy can come
   * back round while its rewrite is still being written.
   */
  rephraseVariant(card: TFile, question: string): Promise<boolean> {
    const key = card.path + "\0" + question.trim();
    const running = this.rephrasing.get(key);
    if (running) return running;
    const run = this.runRephrase(card, question).finally(() => this.rephrasing.delete(key));
    this.rephrasing.set(key, run);
    return run;
  }

  private async runRephrase(card: TFile, question: string): Promise<boolean> {
    if (!aiEnabled(this.plugin)) return false;
    try {
      const parsed = parseQABlock(await this.plugin.app.vault.read(card));
      const target = parsed.variants.find(v => v.question.trim() === question.trim());
      if (!target || !parsed.body.trim() || !WRITABLE_TYPES.has(target.exerciseType)) return false;

      void recordFeedback(this.plugin, [{ kind: "too-easy", type: target.exerciseType, before: target.question.split("\n")[0] }]);
      const result = await writeCardsFor(this.plugin, {
        fact: parsed.body,
        mode: "repair",
        sourceFile: parentNoteOf(this.plugin, card),
        repair: { type: target.exerciseType, label: target.question.split("\n")[0], reason: PregenManager.REPHRASE_REASON },
      });
      const replacement = result.kind === "cards" ? result.cards[0]?.variant : undefined;
      if (!replacement || replacement.question.trim() === target.question.trim()) return false;

      await this.plugin.cardStore.updateVariants(card, (vs) => {
        const idx = vs.findIndex(v => v.question.trim() === question.trim());
        if (idx === -1) return;
        vs[idx] = {
          ...vs[idx],
          exerciseType: replacement.exerciseType,
          question: replacement.question,
          answer: replacement.answer,
          rephrase: false,
          // Every one of these was bound to the old wording: alternates the
          // learner gave for the old question, gaps that no longer exist, and
          // a speed record set on a different question.
          acceptedAnswers: [],
          knownIncorrect: [],
          gapDifficulties: undefined,
          recordMs: null,
        };
      });
      this.plugin.qaCache.delete(card.path);
      return true;
    } catch (err) {
      console.debug("[Iris] rephrase failed", err);
      return false;
    }
  }

  /**
   * Finish rewrites the review flagged but couldn't complete — the button was
   * pressed offline, or the call failed. Only writable types are retried, so a
   * hand-authored card doesn't burn a call on every pass.
   */
  private async retryPendingRephrases(card: TFile): Promise<void> {
    try {
      const parsed = parseQABlock(await this.plugin.app.vault.read(card));
      for (const v of parsed.variants.filter(v => v.rephrase && WRITABLE_TYPES.has(v.exerciseType))) {
        await this.rephraseVariant(card, v.question);
      }
    } catch { /* a pending rewrite must never block card writing */ }
  }

  /**
   * Queue every fact in the cards folder that has no cards yet, due or not,
   * so the writer covers them in the background. Skipped: facts the learner
   * kept for hand-writing or the writer declined (`ai-cards`), images (their
   * cards are hand-made), and grouped facts still waiting to be started —
   * those are written when started, so nothing is spent on them up front.
   * Returns how many were queued.
   */
  async queueFactsWithoutCards(): Promise<number> {
    if (!aiEnabled(this.plugin)) return 0;
    const prefix = (this.plugin.settings.cardsFolder.trim() || "Iris Cards") + "/";
    let queued = 0;
    for (const file of this.plugin.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(prefix) || this.plugin.qaCache.has(file.path)) continue;
      const fm = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.["waiting"] || fm?.[AI_CARDS_KEY]) continue;
      let parsed;
      try { parsed = parseQABlock(await this.plugin.app.vault.cachedRead(file)); } catch { continue; }
      if (parsed.variants.length > 0 || !parsed.body.trim() || factImagePath(parsed.body)) continue;
      this.enqueuePregen(file, 0);
      queued++;
    }
    if (queued > 0) this.drainPregenQueue(this.plugin.settings.anthropicApiKey);
    return queued;
  }

  pregenerateQA(card: TFile, apiKey: string, priority = 1): void {
    if (!aiEnabled(this.plugin)) return;
    this.enqueuePregen(card, priority);
    this.drainPregenQueue(apiKey);
  }

  /** Map local pregeneration priority (0=background, 1=normal, 2=user-triggered)
   *  to relay priority (0-10 scale, lower = processed first). */
  private static toRelayPriority(localPriority: number): number {
    if (localPriority >= 2) return 1;
    if (localPriority <= 0) return 8;
    return 5;
  }

  private drainPregenQueue(apiKey: string): void {
    while (this.pregenRunning < this.PREGEN_CONCURRENCY && this.pregenQueue.length > 0) {
      const entry = this.pregenQueue.shift()!;
      const { card, priority: localPriority, resolve } = entry;
      this.pregenQueued.delete(card.path);
      this.pregenRunning++;
      void (async () => {
        let existingVariants: QAVariant[] = [];
        try {
          // Ahead of the read, so a rewrite that didn't land at press time is
          // reflected in the variants this pass resolves.
          await this.retryPendingRephrases(card);
          const parsed = parseQABlock(await this.plugin.app.vault.read(card));
          existingVariants = [...parsed.variants];
          const fm = this.plugin.app.metadataCache.getFileCache(card)?.frontmatter;

          // Nothing to write when the fact has cards, is an image (written by
          // hand), or was set aside by the learner or the writer.
          if (existingVariants.length > 0 || factImagePath(parsed.body) || fm?.[AI_CARDS_KEY] || !parsed.body.trim()) {
            await this.plugin.cardStore.updateSuspendedFlag(card, existingVariants);
            resolve(existingVariants);
            return;
          }

          const result = await writeCardsFor(this.plugin, {
            fact: parsed.body,
            mode: "backlog",
            sourceFile: parentNoteOf(this.plugin, card),
            relayPriority: PregenManager.toRelayPriority(localPriority),
          });
          if (result.kind === "declined") {
            await this.plugin.app.fileManager.processFrontMatter(card, (f) => {
              f[AI_CARDS_KEY] = "declined";
              f["ai-declined"] = result.reason;
            });
            resolve([]);
            return;
          }
          if (result.cards.length > 0) await saveAgentCards(this.plugin, card, result.cards, contextLineOf(parsed.body));
          const variants = parseQABlock(await this.plugin.app.vault.read(card)).variants;
          await this.plugin.cardStore.updateSuspendedFlag(card, variants);
          resolve(variants);
        } catch (e) {
          console.debug("[Iris] background card writing failed", e);
          this.plugin.qaCache.delete(card.path);
          // Whatever the card had; an empty result sends the review to its
          // write-a-question step.
          resolve(existingVariants);
        } finally {
          this.pregenRunning--;
          this.drainPregenQueue(apiKey);
        }
      })();
    }
  }
}
