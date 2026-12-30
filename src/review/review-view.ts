import { ItemView, MarkdownRenderer, Menu, Notice, Platform, TFile, TFolder, WorkspaceLeaf, setIcon } from "obsidian";
import type IrisCardsPlugin from "../main";
import { activeModuleFilter, getCardParentNotes, getDueCards, getAllCards, getModules, getParentNoteName, cardHasTag, cardForgettingScore, easeIntoQueue, getWaitingGroups } from "../scheduler";
import { playFeedbackSound, playYaySound } from "./feedback-sound";
import { throwConfetti } from "./confetti";
import { openCardLibrary } from "./card-library";
import { EXERCISE_TYPES, exerciseTypeLabel, type QAVariant } from "../types/exercises";
import { renderCurrentCard, getParsedCached, invalidateParsedCache, releaseCardKeys } from "./renderers";
import { buildCardAuthorForm, variantFactText } from "./card-author";
import { factImagePath } from "../types/image-occlusion";
import { aiEnabled } from "../ai";
import { askableVariants, filterAskable } from "./askable";

/**
 * Narrows a review session to a subset of cards: one note's cards, a single
 * card, a tag (matched against the tags cards inherit from their parents), or
 * every note under a folder. `label` is what the tab title shows.
 */
export interface ReviewScope {
  kind: "note" | "card" | "tag" | "folder";
  value: string;
  label: string;
  /** Go through every card in scope once, due or not, in the order they were
   * written, then stop — rather than the due queue or endless practice. */
  runThrough?: boolean;
}

/** One entry in the review queue: a fact card's file. */
export interface ReviewItem {
  file: TFile;
}

/** Stable identity for per-item session maps (show counts, commits). */
function itemKey(item: ReviewItem): string {
  return item.file.path;
}

/**
 * The prose a captured fact is actually about, for seeding the types whose
 * card *is* that sentence. Embed-only lines are dropped: an image has no words
 * to hide, so a Cloze seeded with `![[diagram.png]]` would just be wrong.
 * Returns undefined when nothing quotable is left.
 */
function factSentence(body: string): string | undefined {
  const text = body
    .split("\n")
    .filter(l => !/^\s*!\[/.test(l))
    .join("\n")
    .trim();
  return text || undefined;
}

export const VIEW_TYPE_REVIEW = "iris-cards-review";

export class ReviewView extends ItemView {
  plugin: IrisCardsPlugin;
  dueCards: ReviewItem[] = [];
  currentItem: ReviewItem | null = null;
  private doneCheckInterval: number | null = null;
  infiniteMode = false;
  /** Set while working through the done card's "Write questions" list: facts
   * with no questions get the write-your-own form even when AI is on. */
  private writingQuestions = false;
  /** Per-item show count within the current infinite session. Each show
   * exponentially deprioritizes an item in the next pick so recently-shown
   * ones don't immediately re-appear. Reset on queue reload. */
  private sessionShowCount = new Map<string, number>();
  /**
   * Key of the item we committed to dueCards[1] on the previous pick. After
   * the user rates the current item, rateCard rotates it to the back, leaving
   * the committed next at dueCards[0]. pickByPriority detects that match and
   * skips re-picking position 0, so the card that was pregenerated as "next"
   * (showNextCard warms dueCards[1]) is the one that actually comes up.
   */
  private committedNextKey: string | null = null;
  moduleFilter = new Set<string>();
  typeFilter = new Set<string>();
  /** Active review scope (note/card/tag/folder), distinct from Obsidian's View.scope. */
  reviewScope: ReviewScope | null = null;
  shownVariants = new Set<string>();
  /**
   * Once a variant has been picked for a card, we commit to it so re-renders
   * show the same question. Cleared when the card leaves the queue
   * (rate/external/load) so infinite-mode revisits can pick a fresh unseen
   * variant.
   */
  private committedVariants = new Map<string, QAVariant>();
  /** Cards behind the current one, most recent last (the back button). */
  private backStack: ReviewItem[] = [];
  /** Cards stepped back past, nearest last (the forward button). */
  private forwardStack: ReviewItem[] = [];
  /** Cards with a review recorded this session. Stepping back to one doesn't
   * record a second review of it. */
  private reviewedKeys = new Set<string>();
  /** Cards answered this session, peeked ones included, for the progress bar. */
  private finishedKeys = new Set<string>();
  /** finishedKeys.size when the end was last celebrated, so the done card can
   * be redrawn without setting it off again. */
  private celebratedCount = 0;
  /** finishedKeys.size when the queue was last loaded. */
  private finishedAtLoad = 0;
  /** The already-reviewed card currently being revisited, if any. */
  private revisitKey: string | null = null;
  /** The question last shown per card, so stepping back finds the same one. */
  private lastShownVariants = new Map<string, QAVariant>();
  /** True while a rating or a step is moving the queue. */
  private queueBusy = false;
  private backBtn: HTMLElement | null = null;
  private forwardBtn: HTMLElement | null = null;
  private filterBtn: HTMLElement | null = null;
  private noteFilterBtn: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  scrollBody: HTMLDivElement | null = null;
  layoutReady = false;
  private audioCtx: AudioContext | null = null;
  currentCardEl: HTMLElement | null = null;
  currentVariant: QAVariant | null = null;
  peekedAnswer = false;
  scrollAnimId = 0;
  /** Stops watching for the mobile keyboard opening over the current card. */
  private stopKeyboardWatch: (() => void) | null = null;
  renderStateCache = new Map<string, Record<string, unknown>>();

  constructor(leaf: WorkspaceLeaf, plugin: IrisCardsPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.moduleFilter = new Set(plugin.settings.reviewModuleFilter);
    this.typeFilter = new Set(plugin.settings.reviewTypeFilter);
  }

  getViewType(): string {
    return VIEW_TYPE_REVIEW;
  }

  getDisplayText(): string {
    return this.reviewScope ? `Cards: ${this.reviewScope.label}` : "Cards";
  }

  getIcon(): string {
    return "loader";
  }

  async onOpen(): Promise<void> {
    this.plugin.reviewViews.add(this);
    if (!this.backBtn) this.addHeaderActions();
    await this.loadDueCards();
  }

  async onClose(): Promise<void> {
    this.stopKeyboardWatch?.();
    this.plugin.reviewViews.delete(this);
    this.clearDoneCheck();
    this.layoutReady = false;
    this.contentEl.empty();
  }

  async setScope(scope: ReviewScope | null): Promise<void> {
    this.reviewScope = scope;
    this.layoutReady = false;
    this.shownVariants.clear();
    await this.loadDueCards();
  }

  /**
   * Apply the tag/folder/card scopes, which the scheduler queries don't know
   * about (note scope is passed to them directly as `noteFilter`).
   */
  private filterByScope(files: TFile[]): TFile[] {
    const s = this.reviewScope;
    if (!s) return files;
    switch (s.kind) {
      case "tag":
        return files.filter(f => cardHasTag(this.app.metadataCache.getFileCache(f)?.frontmatter, s.value));
      case "folder":
        return files.filter(f => {
          const parent = getParentNoteName(this.app.metadataCache.getFileCache(f)?.frontmatter);
          if (!parent) return false;
          const dest = this.app.metadataCache.getFirstLinkpathDest(parent, f.path);
          return !!dest && dest.path.startsWith(s.value + "/");
        });
      case "card":
        return files.filter(f => f.path === s.value);
      default:
        return files;
    }
  }

  /**
   * Notes blocked from review. Read from settings each time so a rename
   * (which main.ts follows in settings) is picked up. A note or single card
   * the user explicitly picked to review is honoured even if blocked.
   */
  private get blockedNotes(): Set<string> | undefined {
    if (this.reviewScope?.kind === "note" || this.reviewScope?.kind === "card") return undefined;
    const blocked = this.plugin.settings.reviewBlockedNotes;
    return blocked.length > 0 ? new Set(blocked) : undefined;
  }

  getRenderState(cardFile: TFile, variant: QAVariant): Record<string, unknown> {
    const key = cardFile.path + "\0" + variant.question;
    let state = this.renderStateCache.get(key);
    if (!state) {
      state = {};
      this.renderStateCache.set(key, state);
    }
    return state;
  }

  /**
   * Pick a variant for `file` and commit to it, or return the existing commit
   * if it's still in the active set. Does NOT mark the variant as seen — that
   * happens when the card actually becomes current (see markCommitSeen).
   * Returns null when there are no usable variants.
   */
  commitVariantFor(file: TFile, variants: QAVariant[]): QAVariant | null {
    const active = askableVariants(this.plugin, variants, this.typeFilter);
    if (active.length === 0) return null;
    const existing = this.committedVariants.get(file.path);
    if (existing) {
      const stillActive = active.find(v => v.question === existing.question);
      if (stillActive) {
        this.committedVariants.set(file.path, stillActive);
        return stillActive;
      }
      this.committedVariants.delete(file.path);
    }
    const picked = this.pickFreshVariant(file, active);
    this.committedVariants.set(file.path, picked);
    return picked;
  }

  /** Drop the commitment for a card (called when it leaves the queue). */
  clearCommit(path: string): void {
    this.committedVariants.delete(path);
  }

  /** Record that a committed variant was actually presented to the user. */
  markCommitSeen(file: TFile, variant: QAVariant): void {
    this.shownVariants.add(file.path + "\0" + variant.question);
    this.lastShownVariants.set(file.path, variant);
  }

  private async goBack(): Promise<void> {
    if (this.queueBusy) return;
    const target = this.popLiveItem(this.backStack);
    if (!target) return;
    if (this.currentItem) this.forwardStack.push(this.currentItem);
    await this.stepTo(target);
  }

  /** Forward retraces steps taken back; past those, it skips to the next card
   * and leaves this one for later. */
  private async goForward(): Promise<void> {
    if (this.queueBusy || !this.canGoForward()) return;
    const target = this.popLiveItem(this.forwardStack);

    const leaving = this.currentItem!;
    const key = itemKey(leaving);
    this.backStack.push(leaving);
    this.dueCards = this.dueCards.filter(i => itemKey(i) !== key);
    // A reviewed card is finished with, unless infinite mode is cycling the queue.
    if (this.infiniteMode || !this.reviewedKeys.has(key)) this.dueCards.push(leaving);
    await this.stepTo(target);
  }

  /** Show `target` next, or the head of the queue when there's no target. */
  private async stepTo(target: ReviewItem | null): Promise<void> {
    this.queueBusy = true;
    try {
      releaseCardKeys(this);
      this.revisitKey = null;
      if (target) {
        const key = itemKey(target);
        this.dueCards = [target, ...this.dueCards.filter(i => itemKey(i) !== key)];
        this.committedNextKey = key;
        const shown = this.lastShownVariants.get(target.file.path);
        if (shown) this.committedVariants.set(target.file.path, shown);
        if (this.reviewedKeys.has(key)) this.revisitKey = key;
      }
      await this.showNextCard();
    } finally {
      this.queueBusy = false;
      this.updateCardNavButtons();
    }
  }

  /** Pop the nearest item whose card still exists. */
  private popLiveItem(stack: ReviewItem[]): ReviewItem | null {
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (this.app.vault.getAbstractFileByPath(item.file.path)) return item;
    }
    return null;
  }

  private updateCardNavButtons(): void {
    const setDisabled = (btn: HTMLElement | null, disabled: boolean) => {
      if (!btn) return;
      btn.toggleClass("is-disabled", disabled);
      btn.setAttr("aria-disabled", String(disabled));
    };
    setDisabled(this.backBtn, this.backStack.length === 0);
    setDisabled(this.forwardBtn, !this.canGoForward());
  }

  /** There's somewhere to go: a step to retrace, another card, or — from a
   * revisit of the last card — back out to the end of the queue. */
  private canGoForward(): boolean {
    if (!this.currentItem) return false;
    return this.forwardStack.length > 0 || this.dueCards.length > 1
      || (!this.infiniteMode && this.reviewedKeys.has(itemKey(this.currentItem)));
  }

  private pickFreshVariant(file: TFile, active: QAVariant[]): QAVariant {
    // Prefer harder questions (higher difficulty), then never-reviewed, then
    // oldest-reviewed.
    const pickHardest = (pool: QAVariant[]): QAVariant =>
      pool.reduce((best, v) => {
        const bD = best.difficulty ?? 0;
        const vD = v.difficulty ?? 0;
        if (vD > bD) return v;
        if (vD < bD) return best;
        if (best.lastReviewed === null) return best;
        if (v.lastReviewed === null) return v;
        return v.lastReviewed < best.lastReviewed ? v : best;
      }, pool[0]);

    if (this.infiniteMode) {
      const unseen = active.filter(v => !this.shownVariants.has(file.path + "\0" + v.question));
      return pickHardest(unseen.length > 0 ? unseen : active);
    }
    return pickHardest(active);
  }

  clearDoneCheck(): void {
    if (this.doneCheckInterval !== null) {
      window.clearInterval(this.doneCheckInterval);
      this.doneCheckInterval = null;
    }
  }

  /** The due (or, in infinite mode, full) queue. */
  private async fetchQueue(): Promise<ReviewItem[]> {
    // The module filter is an ambient default for the open-ended review. An
    // explicit scope (a note, tag, folder, or single card the user picked) is
    // a direct request for that content — honour it regardless of which
    // modules happen to be filtered, or a module-less note the user
    // explicitly asked to review would silently show nothing.
    const mf = this.reviewScope ? undefined : activeModuleFilter(this.app, this.plugin.settings.cardsFolder, this.moduleFilter);
    const nf = this.reviewScope?.kind === "note" ? this.reviewScope.value : undefined;
    if (this.reviewScope?.kind === "card") {
      // A single-card practice session includes the card whether or not it's due.
      const file = this.app.vault.getAbstractFileByPath(this.reviewScope.value);
      return file instanceof TFile ? [{ file }] : [];
    }
    if (this.reviewScope?.runThrough) {
      // Card filenames are creation timestamps, so this is writing order.
      const all = this.filterByScope(getAllCards(this.app, this.plugin.settings.cardsFolder, undefined, nf, true));
      return all.sort((a, b) => a.basename.localeCompare(b.basename)).map(f => ({ file: f }));
    }
    const facts = this.filterByScope(this.infiniteMode
      ? await getAllCards(this.app, this.plugin.settings.cardsFolder, mf, nf, true, this.blockedNotes)
      : await getDueCards(this.app, this.plugin.settings.cardsFolder, 0, mf, this.plugin.settings.desiredRetention, nf, this.blockedNotes));
    // Infinite mode picks its own order as it goes.
    return (this.infiniteMode ? facts : easeIntoQueue(this.app, facts)).map(f => ({ file: f }));
  }

  /**
   * Load the queue and show its first card. This starts a new session, with
   * progress back at zero, unless `keepProgress`: narrowing or adding to the
   * same session (a filter, starting a waiting fact) doesn't undo what's done.
   */
  async loadDueCards(keepProgress = false): Promise<void> {
    this.writingQuestions = false;
    this.dueCards = await this.fetchQueue();
    this.sessionShowCount.clear();
    this.committedVariants.clear();
    this.committedNextKey = null;
    this.currentItem = null;
    this.backStack = [];
    this.forwardStack = [];
    this.reviewedKeys.clear();
    if (!keepProgress) this.finishedKeys.clear();
    this.finishedAtLoad = this.celebratedCount = this.finishedKeys.size;
    this.revisitKey = null;
    this.lastShownVariants.clear();
    if (this.dueCards.length === 0) {
      this.renderDoneCard();
      return;
    }

    await this.plugin.pregen.pregenerateAll();
    await this.showNextCard();
  }

  /**
   * Weighted random pick over the infinite-mode queue, weighting each card by
   * its current forgetting probability and discounting by how many times we've
   * already shown it this session. The picked card is rotated to dueCards[0]
   * so downstream code (which treats the queue head as "current") works.
   *
   * Also pre-picks dueCards[1] using the same weighted scheme and remembers
   * its path in committedNextCardPath. When the user rates the current card,
   * rateCard rotates it to the back, leaving the committed next at position 0;
   * the next call detects that and skips re-picking position 0, so the card
   * showNextCard pregenerated as "next" is the one that actually comes up.
   */
  private pickByPriority(): void {
    if (this.dueCards.length === 0) {
      this.committedNextKey = null;
      return;
    }
    // If the previous pick committed a "next" and it's now at position 0
    // (because rateCard rotated the previous current to the back),
    // honor that commitment instead of re-picking — it's the card whose
    // question was already pregenerated.
    const honorCommitted = this.committedNextKey !== null
      && this.dueCards[0] && itemKey(this.dueCards[0]) === this.committedNextKey;
    if (!honorCommitted) {
      const picked = this.weightedPick(this.dueCards.slice(0));
      if (picked) {
        const idx = this.dueCards.indexOf(picked);
        if (idx > 0) {
          this.dueCards.splice(idx, 1);
          this.dueCards.unshift(picked);
        }
      }
    }
    // Lock in the next card so its preview is what the user actually sees next.
    if (this.dueCards.length >= 2) {
      const tail = this.dueCards.slice(1);
      const next = this.weightedPick(tail);
      if (next) {
        const idx = this.dueCards.indexOf(next);
        if (idx > 1) {
          this.dueCards.splice(idx, 1);
          this.dueCards.splice(1, 0, next);
        }
        this.committedNextKey = itemKey(next);
      } else {
        this.committedNextKey = null;
      }
    } else {
      this.committedNextKey = null;
    }
  }

  /** FSRS forgetting probability for a queue item. */
  private itemForgettingScore(item: ReviewItem): number {
    return cardForgettingScore(this.app.metadataCache.getFileCache(item.file)?.frontmatter);
  }

  /** Weighted random pick by forgetting probability, discounted per session
   * show (halved per show, capped at 6) — same scheme as the audio view's
   * weightedForgettingPick. */
  private weightedPick(pool: ReviewItem[]): ReviewItem | null {
    if (pool.length === 0) return null;
    const scored = pool.map(item => {
      let score = this.itemForgettingScore(item);
      const shown = Math.min(6, this.sessionShowCount.get(itemKey(item)) ?? 0);
      if (shown > 0) score *= Math.pow(0.5, shown);
      return { item, score: Math.max(0.001, score) };
    });
    const total = scored.reduce((s, x) => s + x.score, 0);
    let r = Math.random() * total;
    let picked = scored[0].item;
    for (const x of scored) {
      r -= x.score;
      if (r <= 0) { picked = x.item; break; }
    }
    return picked;
  }

  ensureLayout(): void {
    if (this.layoutReady) return;

    const container = this.contentEl;
    container.empty();
    container.addClass("iris-review");

    // The controls live in the pane's own header (addHeaderActions) and its
    // "More options" menu (onPaneMenu), like Obsidian's built-in views — the
    // content area is just the cards.
    this.progressEl = container.createDiv({ cls: "iris-progress", attr: { role: "progressbar", "aria-valuemin": "0" } });
    this.progressEl.createDiv({ cls: "iris-progress-fill" });
    this.scrollBody = container.createDiv({ cls: "iris-scroll-body" });

    this.layoutReady = true;

    // No virtual-keyboard handling here on purpose. Obsidian mobile already
    // resizes its own webview when the keyboard opens; a plugin re-measuring
    // the visual viewport and clamping its container on top of that is fighting
    // the host for control of the layout, and every such adjustment lands
    // mid-IME-composition — which is what garbled and reversed typed text.
    // If the bottom of a card turns out to be genuinely unreachable behind the
    // keyboard, fix it with layout (the scroll body owning its own height) and
    // never with a scroll or reflow driven by viewport events while typing.
    // (showQuestionAboveKeyboard scrolls only before the first keystroke.)
  }

  /** How far through the queue this session is. Hidden where there's no end to
   * measure against: infinite mode, writing sessions, or a single card. */
  private updateProgress(): void {
    const el = this.progressEl;
    if (!el) return;
    // A reviewed card being revisited is in the queue but isn't left to do.
    const left = new Set(this.dueCards.map(itemKey).filter(k => !this.reviewedKeys.has(k)));
    const done = [...this.finishedKeys].filter(k => !left.has(k)).length;
    const total = done + left.size;
    el.toggleClass("iris-hidden", this.infiniteMode || this.writingQuestions || total < 2);
    el.setAttr("aria-valuemax", String(total));
    el.setAttr("aria-valuenow", String(done));
    el.setAttr("aria-label", `${done} of ${total} done`);
    el.querySelector<HTMLElement>(".iris-progress-fill")!.style.width = `${total > 0 ? (done / total) * 100 : 0}%`;
  }

  /**
   * The always-visible controls, as view-header actions. Added once per view:
   * unlike the content area, the header isn't rebuilt when the queue reloads.
   * Obsidian puts each new action in front of the earlier ones, so they're
   * added right-to-left.
   */
  private addHeaderActions(): void {
    this.addAction("book-open", "Card library", () => {
      void openCardLibrary(this.plugin);
    });

    this.noteFilterBtn = this.addAction("files", "Filter notes", (evt) => {
      this.showNoteFilterMenu(evt);
    });
    this.filterBtn = this.addAction("list-filter", "Filter questions", (evt) => {
      this.showCardFilterMenu(evt);
    });
    this.updateFilterButton();

    this.forwardBtn = this.addAction("chevron-right", "Next card", () => {
      if (!this.forwardBtn?.hasClass("is-disabled")) void this.goForward();
    });
    this.backBtn = this.addAction("chevron-left", "Previous card", () => {
      if (!this.backBtn?.hasClass("is-disabled")) void this.goBack();
    });
    this.updateCardNavButtons();
  }

  /** Session toggles and the cache reset, in the pane's "More options" menu. */
  onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    if (source !== "more-options") return;

    const toggle = (title: string, icon: string, on: boolean, onChange: (v: boolean) => void | Promise<void>) => {
      menu.addItem(item => item
        .setSection("iris-review")
        .setTitle(title)
        .setIcon(icon)
        .setChecked(on)
        .onClick(() => void onChange(!on)));
    };

    if (this.writingQuestions) {
      menu.addItem(item => item
        .setSection("iris-mode")
        .setTitle("Back to review")
        .setIcon("layers")
        .onClick(() => void this.loadDueCards()));
    } else {
      menu.addItem(item => item
        .setSection("iris-mode")
        .setTitle("Write questions by hand")
        .setIcon("pencil")
        .onClick(() => void this.startWritingQuestions()));
    }

    toggle("Infinite mode", "infinity", this.infiniteMode, async () => {
      this.infiniteMode = !this.infiniteMode;
      this.shownVariants.clear();
      this.layoutReady = false;
      await this.loadDueCards();
    });

    toggle("Sound", "volume-2", this.plugin.settings.soundFeedback, async (v) => {
      await this.plugin.updateSetting("soundFeedback", v);
    });

    toggle("Flash", "zap", this.plugin.settings.flashFeedback, async (v) => {
      await this.plugin.updateSetting("flashFeedback", v);
    });

    if (this.plugin.settings.aiFeatures) {
      toggle("LLM marking", "brain-circuit", this.plugin.settings.autoMark, async (v) => {
        await this.plugin.updateSetting("autoMark", v);
        if (this.currentItem && this.currentVariant && this.currentCardEl && this.scrollBody) {
          if (!this.plugin.settings.anthropicApiKey && !(this.plugin.app as any).irisRelay) return;
          this.currentCardEl.remove();
          await renderCurrentCard(this, this.scrollBody, this.currentItem.file, this.currentVariant);
        }
      });

      // Cache clear strips stored QA blocks so the AI can regenerate them.
      // With AI off there is no regeneration — it would just destroy
      // hand-written cards — so it only exists when AI features are on.
      menu.addItem(item => item
        .setSection("danger")
        .setTitle("Clear question cache")
        .setIcon("trash-2")
        .setWarning(true)
        .onClick(async () => {
          this.plugin.qaCache.clear();
          await this.plugin.cardStore.stripAllQABlocks(this.plugin.settings.cardsFolder);
        }));
    }
  }

  /**
   * Module and question-type filters as one Obsidian menu of checkable items.
   * A menu closes on every click, so it reopens where it was after each
   * toggle — picking several modules shouldn't mean reopening it each time.
   */
  private showCardFilterMenu(evt: MouseEvent | { x: number; y: number }): void {
    const pos = evt instanceof MouseEvent ? null : evt;
    const menu = new Menu();

    const addGroup = (
      title: string,
      section: string,
      items: { value: string; label: string }[],
      selected: Set<string>,
      settingKey: "reviewModuleFilter" | "reviewTypeFilter",
    ) => {
      menu.addItem(item => item.setSection(section).setTitle(title).setIsLabel(true));
      for (const it of items) {
        menu.addItem(item => item
          .setSection(section)
          .setTitle(it.label)
          .setChecked(selected.has(it.value))
          .onClick(async () => {
            if (selected.has(it.value)) selected.delete(it.value);
            else selected.add(it.value);
            this.updateFilterButton();
            this.showCardFilterMenu(at);
            this.plugin.settings[settingKey] = [...selected];
            await this.plugin.saveSettings();
            this.plugin.updateBadge();
            this.layoutReady = false;
            await this.loadDueCards(true);
          }));
      }
    };

    const modules = getModules(this.app, this.plugin.settings.cardsFolder);
    if (modules.length > 0) {
      addGroup("Modules", "iris-modules", modules.map(m => ({ value: m.code, label: m.name })), this.moduleFilter, "reviewModuleFilter");
    }
    addGroup(
      "Question types", "iris-types",
      EXERCISE_TYPES.map(t => ({ value: t, label: exerciseTypeLabel(t) })),
      this.typeFilter, "reviewTypeFilter",
    );

    if (this.moduleFilter.size + this.typeFilter.size > 0) {
      menu.addItem(item => item
        .setSection("iris-clear")
        .setTitle("Clear filters")
        .setIcon("x")
        .onClick(async () => {
          this.moduleFilter.clear();
          this.typeFilter.clear();
          this.updateFilterButton();
          this.plugin.settings.reviewModuleFilter = [];
          this.plugin.settings.reviewTypeFilter = [];
          await this.plugin.saveSettings();
          this.plugin.updateBadge();
          this.layoutReady = false;
          await this.loadDueCards(true);
        }));
    }

    let at: { x: number; y: number };
    if (pos) {
      at = pos;
    } else {
      const rect = (this.filterBtn ?? (evt as MouseEvent).target as HTMLElement).getBoundingClientRect();
      at = { x: rect.left, y: rect.bottom };
    }
    menu.showAtPosition(at);
  }

  /**
   * Every note that has cards, ticked while its cards are in review. Untick a
   * note to keep its cards out. Like the question filter, the menu reopens in
   * place after each toggle.
   */
  private showNoteFilterMenu(evt: MouseEvent | { x: number; y: number }): void {
    let at: { x: number; y: number };
    if (evt instanceof MouseEvent) {
      const rect = (this.noteFilterBtn ?? evt.target as HTMLElement).getBoundingClientRect();
      at = { x: rect.left, y: rect.bottom };
    } else {
      at = evt;
    }
    const menu = new Menu();
    const blocked = this.plugin.settings.reviewBlockedNotes;
    const notes = getCardParentNotes(this.app, this.plugin.settings.cardsFolder);

    menu.addItem(item => item.setSection("iris-notes").setTitle("Notes").setIsLabel(true));
    if (notes.length === 0) {
      menu.addItem(item => item.setSection("iris-notes").setTitle("No notes have cards yet").setDisabled(true));
    }
    for (const note of notes) {
      const included = !blocked.includes(note.path);
      menu.addItem(item => item
        .setSection("iris-notes")
        .setTitle(note.basename)
        .setChecked(included)
        .onClick(() => {
          const current = this.plugin.settings.reviewBlockedNotes;
          // setBlockedNotes updates settings before its first await, so the
          // reopened menu already shows the new tick.
          void this.setBlockedNotes(included ? [...current, note.path] : current.filter(p => p !== note.path));
          this.showNoteFilterMenu(at);
        }));
    }

    if (blocked.length > 0) {
      menu.addItem(item => item
        .setSection("iris-clear")
        .setTitle("Include all notes")
        .setIcon("x")
        .onClick(() => void this.setBlockedNotes([])));
    }
    menu.showAtPosition(at);
  }

  /** Light the filter action while any filter narrows the queue. */
  private updateFilterButton(): void {
    this.filterBtn?.toggleClass("is-active", this.moduleFilter.size + this.typeFilter.size > 0);
    this.noteFilterBtn?.toggleClass("is-active", this.plugin.settings.reviewBlockedNotes.length > 0);
  }

  private async setBlockedNotes(paths: string[]): Promise<void> {
    this.plugin.settings.reviewBlockedNotes = paths;
    await this.plugin.saveSettings();
    this.updateFilterButton();
    this.plugin.updateBadge();
    this.layoutReady = false;
    await this.loadDueCards(true);
  }

  scrollToCenter(el: HTMLElement): void {
    const body = this.scrollBody;
    if (!body) return;
    const id = ++this.scrollAnimId;
    requestAnimationFrame(() => {
      if (id !== this.scrollAnimId) return;
      // Centring a card that's taller than the pane lands you in its middle,
      // with the question already scrolled off the top — read it from the top
      // instead. Only cards that fit get centred.
      const target = el.offsetHeight > body.clientHeight
        ? el.offsetTop
        : el.offsetTop - (body.clientHeight - el.offsetHeight) / 2;
      const start = body.scrollTop;
      const delta = target - start;
      if (Math.abs(delta) < 1) { body.scrollTop = target; return; }
      const duration = 400;
      const t0 = performance.now();
      const step = (now: number) => {
        if (id !== this.scrollAnimId) return;
        const p = Math.min((now - t0) / duration, 1);
        const ease = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
        body.scrollTop = start + delta * ease;
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  /**
   * On mobile a new card focuses its answer box, and the keyboard that opens
   * can push the question out of view. Bring it back when the pane shrinks,
   * but only until the first keystroke: scrolling while a word is being
   * composed garbles the typed text (see ensureLayout). A touch on the card
   * also ends it, so it never fights a manual scroll.
   */
  showQuestionAboveKeyboard(card: HTMLElement): void {
    this.stopKeyboardWatch?.();
    const body = this.scrollBody;
    if (!Platform.isMobile || !body) return;

    let height = body.clientHeight;
    const observer = new ResizeObserver(() => {
      const shrunk = body.clientHeight < height;
      height = body.clientHeight;
      const focused = document.activeElement;
      if (shrunk && focused instanceof HTMLInputElement && card.contains(focused)) this.scrollToCenter(card);
    });
    const events = ["keydown", "beforeinput", "compositionstart", "touchmove"];
    const stop = () => {
      observer.disconnect();
      for (const type of events) card.removeEventListener(type, onUserInput, true);
      this.stopKeyboardWatch = null;
    };
    const onUserInput = () => {
      stop();
      this.scrollAnimId++; // cancel a scroll that's still animating
    };
    for (const type of events) card.addEventListener(type, onUserInput, { capture: true, passive: true });
    observer.observe(body);
    this.stopKeyboardWatch = stop;
  }

  renderDoneCard(): void {
    this.stopKeyboardWatch?.();
    const wasWriting = this.writingQuestions;
    this.writingQuestions = false;
    this.currentItem = null;
    this.clearDoneCheck();
    this.ensureLayout();
    this.updateCardNavButtons();
    this.updateProgress();
    const body = this.scrollBody!;
    clearHoverTooltips(body);
    body.empty();

    const card = body.createDiv({ cls: "iris-card iris-done-card" });

    if (wasWriting) {
      // The end of a writing session. Review starts only when you ask: no
      // polling here, so due cards never take over from writing on their own.
      card.createEl("p", { text: "Every fact has questions." });
      const review = card.createEl("button", { cls: "mod-cta", text: "Review due cards" });
      review.addEventListener("click", () => void this.loadDueCards());
      this.scrollToCenter(card);
      return;
    }

    // Distinguish "nothing due" from a misconfigured cards folder. If the
    // folder setting is blank or points at something that isn't a folder, the
    // queue is empty for a reason the user needs to fix in settings — not
    // because they've reviewed everything.
    const folderPath = this.plugin.settings.cardsFolder;
    const folder = folderPath ? this.app.vault.getAbstractFileByPath(folderPath) : null;
    if (!folderPath || !folderPath.trim()) {
      card.createEl("h2", { text: "No cards folder set" });
      const p = card.createEl("p", { text: "Set the cards folder in " });
      this.appendSettingsLink(p, "Iris Cards settings");
      p.appendText(" to start reviewing.");
    } else if (!(folder instanceof TFolder)) {
      card.createEl("h2", { text: "Cards folder not found" });
      const p = card.createEl("p", { text: `No folder named "${folderPath}" exists. Check the cards folder in ` });
      this.appendSettingsLink(p, "Iris Cards settings");
      p.appendText(".");
    } else if (getAllCards(this.app, folderPath).length === 0) {
      card.createEl("h2", { text: "No cards yet" });
      card.createEl("p", { text: `The folder "${folderPath}" doesn't contain any cards.` });
    } else if (this.reviewScope?.runThrough) {
      this.celebrateEnd(card);
      card.createEl("p", { text: `Finished every card from ${this.reviewScope.label}.` });
      const scope = this.reviewScope;
      const more = card.createEl("button", { cls: "mod-cta", text: "Keep practising" });
      more.addEventListener("click", () => {
        // Same cards, shuffled and endless, until the learner stops.
        this.infiniteMode = true;
        void this.setScope({ kind: scope.kind, value: scope.value, label: scope.label });
      });
      this.scrollToCenter(card);
      // A run-through is one pass. Polling would refill the queue with the
      // same cards and start it over.
      return;
    } else {
      this.celebrateEnd(card);
      card.createEl("p", { text: "No cards due for review." });
      void this.renderWaitingGroups(card);
      void this.renderUnwrittenFacts(card);
    }

    this.scrollToCenter(card);

    // Poll for newly due cards. Only ones with a question to ask: the rest
    // would be skipped straight back to this card, redrawing it every time.
    const interval = window.setInterval(async () => {
      const files = (await this.fetchQueue()).map(i => i.file);
      const items = (await filterAskable(this.plugin, files, this.typeFilter)).map(file => ({ file }));
      // Something else may have started while the cards were being read.
      if (this.doneCheckInterval !== interval) return;
      if (items.length > 0) {
        this.clearDoneCheck();
        this.dueCards = items;
        await this.plugin.pregen.pregenerateAll();
        await this.showNextCard();
      }
    }, 10_000);
    this.doneCheckInterval = interval;
  }

  /** "Yay!", a fanfare and confetti for reaching the end of the queue. Only
   * after answering something: opening an empty queue, or filtering down to
   * one, isn't an achievement. */
  private celebrateEnd(card: HTMLElement): void {
    if (this.finishedKeys.size === this.finishedAtLoad) return;
    card.createEl("h2", { text: "Yay!" });
    if (this.finishedKeys.size <= this.celebratedCount) return;
    this.celebratedCount = this.finishedKeys.size;
    if (this.plugin.settings.soundFeedback) playYaySound(this.getOrCreateAudioCtx());
    if (this.plugin.settings.flashFeedback) throwConfetti(this.contentEl);
  }

  /**
   * Groups with facts still waiting to be started, shown on the done card so
   * new material is pulled in when the user has capacity, never pushed by a
   * heuristic. Starting a group member clears its `waiting` flag; the new
   * item is never-reviewed, so it's due immediately.
   */
  private async renderWaitingGroups(card: HTMLElement): Promise<void> {
    const groups = getWaitingGroups(this.app, this.plugin.settings.cardsFolder);
    if (groups.length === 0) return;
    const wrap = card.createDiv({ cls: "iris-waiting-groups" });
    wrap.createDiv({ cls: "iris-waiting-title", text: "Waiting to be started" });

    for (const g of groups) {
      const row = wrap.createDiv({ cls: "iris-waiting-row" });
      row.createSpan({ cls: "iris-waiting-name", text: `${g.name} — ${g.started} of ${g.total} started` });
      const btn = row.createEl("button", { cls: "iris-waiting-start", text: "Start next" });
      btn.addEventListener("click", async () => {
        const file = this.app.vault.getAbstractFileByPath(g.nextPath);
        if (!(file instanceof TFile)) return;
        btn.disabled = true;
        await this.app.fileManager.processFrontMatter(file, (fm) => {
          delete fm["waiting"];
        });
        // The due queue reads the metadata cache, which updates a beat after
        // the frontmatter write — reload once the change lands (with a
        // fallback so a missed event can't strand the view).
        let reloaded = false;
        const reload = () => {
          if (reloaded) return;
          reloaded = true;
          this.app.metadataCache.offref(ref);
          this.plugin.updateBadge();
          void this.loadDueCards(true);
        };
        const ref = this.app.metadataCache.on("changed", (f) => {
          if (f.path === g.nextPath) reload();
        });
        window.setTimeout(reload, 1500);
      });
    }
  }

  /**
   * Started facts that have no reviewable questions yet — offered on
   * the done card so you can write them when you have time, rather than only
   * when each one happens to come due. Uses the same scope as the queue.
   */
  private async renderUnwrittenFacts(card: HTMLElement): Promise<void> {
    if (this.reviewScope?.kind === "card") return;
    const unwritten = await this.collectUnwrittenFacts();
    if (unwritten.length === 0) return;

    const wrap = card.createDiv({ cls: "iris-waiting-groups" });
    const row = wrap.createDiv({ cls: "iris-waiting-row" });
    const n = unwritten.length;
    row.createSpan({ cls: "iris-waiting-name", text: `${n} fact${n === 1 ? " has" : "s have"} no questions yet` });
    const btn = row.createEl("button", { cls: "iris-waiting-start", text: "Write questions" });
    btn.addEventListener("click", () => void this.startWriting(unwritten));
  }

  /**
   * Switch this view to a writing session: one fact without questions at a
   * time, each with the card form, and nothing to review in between. Back to
   * review with the "Review due cards" button at the end, or the pane menu.
   */
  async startWritingQuestions(): Promise<void> {
    await this.startWriting(await this.collectUnwrittenFacts());
  }

  private async startWriting(facts: ReviewItem[]): Promise<void> {
    this.clearDoneCheck();
    releaseCardKeys(this);
    this.writingQuestions = true;
    this.dueCards = facts;
    this.currentItem = null;
    this.backStack = [];
    this.forwardStack = [];
    this.reviewedKeys.clear();
    this.finishedKeys.clear();
    this.finishedAtLoad = this.celebratedCount = 0;
    this.revisitKey = null;
    this.committedVariants.clear();
    this.committedNextKey = null;
    await this.showNextCard();
  }

  /** Started facts in the current scope with no reviewable questions. */
  private async collectUnwrittenFacts(): Promise<ReviewItem[]> {
    if (this.reviewScope?.kind === "card") {
      const file = this.app.vault.getAbstractFileByPath(this.reviewScope.value);
      if (!(file instanceof TFile)) return [];
      let variants: QAVariant[] = [];
      try { variants = (await getParsedCached(this.app, file)).variants; } catch { /* none */ }
      return variants.some(v => !v.suspended && !v.rephrase) ? [] : [{ file }];
    }
    const mf = this.reviewScope ? undefined : activeModuleFilter(this.app, this.plugin.settings.cardsFolder, this.moduleFilter);
    const nf = this.reviewScope?.kind === "note" ? this.reviewScope.value : undefined;
    const files = this.filterByScope(getAllCards(this.app, this.plugin.settings.cardsFolder, mf, nf, true, this.blockedNotes));
    const unwritten: ReviewItem[] = [];
    for (const file of files) {
      let variants: QAVariant[] = [];
      try {
        variants = (await getParsedCached(this.app, file)).variants;
      } catch { /* unreadable card — treated as having no variants */ }
      if (!variants.some(v => !v.suspended && !v.rephrase)) unwritten.push({ file });
    }
    return unwritten;
  }

  /** Append a link that opens this plugin's settings tab. */
  private appendSettingsLink(parent: HTMLElement, text: string): void {
    const link = parent.createEl("a", { text, href: "#", cls: "iris-settings-link" });
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const setting = (this.app as any).setting;
      setting.open();
      setting.openTabById("iris-cards");
    });
  }

  async showNextCard(): Promise<void> {
    this.clearDoneCheck();

    // Skip deleted cards
    while (this.dueCards.length > 0 && !this.app.vault.getAbstractFileByPath(this.dueCards[0].file.path)) {
      this.plugin.qaCache.delete(this.dueCards[0].file.path);
      this.clearCommit(this.dueCards[0].file.path);
      this.dueCards.shift();
    }

    if (this.dueCards.length === 0) {
      this.renderDoneCard();
      this.plugin.updateBadge();
      return;
    }

    if (this.infiniteMode) {
      this.pickByPriority();
      // pickByPriority can surface a card that's been deleted; re-skip from head.
      while (this.dueCards.length > 0 && !this.app.vault.getAbstractFileByPath(this.dueCards[0].file.path)) {
        this.plugin.qaCache.delete(this.dueCards[0].file.path);
        this.dueCards.shift();
      }
      if (this.dueCards.length === 0) {
        this.renderDoneCard();
        this.plugin.updateBadge();
        return;
      }
    }

    const item = this.dueCards[0];
    this.currentItem = item;
    // A card that's already been reviewed is answered as if peeked: Next, with
    // nothing recorded, so stepping back can't count one review twice.
    this.peekedAnswer = itemKey(item) === this.revisitKey;
    this.sessionShowCount.set(itemKey(item), (this.sessionShowCount.get(itemKey(item)) ?? 0) + 1);
    this.ensureLayout();
    this.updateCardNavButtons();
    this.updateProgress();

    const ai = aiEnabled(this.plugin);
    const apiKey = this.plugin.settings.anthropicApiKey;

    // Pregenerate next card while user works on current one
    if (ai && !this.writingQuestions && this.dueCards.length > 1) {
      this.plugin.pregen.pregenerateQA(this.dueCards[1].file, apiKey, 2);
    }

    const body = this.scrollBody!;
    // The review page shows exactly one card — the incoming one replaces
    // whatever was there, answered cards included.
    clearHoverTooltips(body);
    body.empty();

    const cardFile = item.file;

    if (!ai || this.writingQuestions) {
      // AI off: render straight from the variants stored on the card — no
      // API key needed, no generation cache.
      let variants: QAVariant[] = [];
      try {
        variants = (await getParsedCached(this.app, cardFile)).variants;
      } catch { /* unreadable card — treated as having no variants */ }
      if (this.writingQuestions) {
        // Writing session: only facts still without questions. One that got
        // questions meanwhile (written elsewhere, or by the AI) drops out.
        if (variants.some(v => !v.suspended && !v.rephrase)) {
          this.dueCards.shift();
          await this.showNextCard();
          return;
        }
        await this.renderAuthorCard(cardFile);
        return;
      }
      const variant = this.commitVariantFor(cardFile, variants);
      if (!variant) {
        // No reviewable question (none written yet, flagged for a rewrite, or
        // none of the filtered types): skip it. Review never stops to ask you
        // to write a card; facts without questions wait for a writing session.
        this.dueCards.shift();
        this.clearCommit(cardFile.path);
        await this.showNextCard();
        return;
      }
      this.markCommitSeen(cardFile, variant);
      this.currentVariant = variant;
      await renderCurrentCard(this, body, cardFile, variant);
      return;
    }

    // Show loading indicator while generating Q&A
    this.plugin.pregen.pregenerateQA(cardFile, apiKey, 2);
    const loadingCard = body.createDiv({ cls: "iris-card" });
    loadingCard.createEl("p", { text: "Generating question\u2026", cls: "iris-loading" });
    this.scrollToCenter(loadingCard);

    let variants: QAVariant[] = [];
    try {
      const cached = this.plugin.qaCache.get(cardFile.path);
      if (cached) variants = await cached;
    } catch {
      // Pregen falls back to existing variants on error; if anything still
      // bubbles up here, treat the card as having no usable variants.
    }

    loadingCard.remove();

    const variant = this.commitVariantFor(cardFile, variants);
    if (!variant) {
      // Still no cards after the writer's turn (an image, a fact it declined
      // or kept for hand-writing, a failed call), or none of the filtered
      // types: skip it. A fact left without questions is offered in the
      // writing session, not in the middle of review.
      this.dueCards.shift();
      this.clearCommit(cardFile.path);
      await this.showNextCard();
      return;
    }
    this.markCommitSeen(cardFile, variant);

    // Create card
    this.currentVariant = variant;
    await renderCurrentCard(this, body, cardFile, variant);
  }

  /**
   * The write-your-own-card interface, used only in a writing session (never
   * mid-review): a fact with no reviewable questions. Shows the fact, a
   * card-type picker, and the chosen type's fields; saving stores the variant
   * on the card and moves on to the next fact. "Later" pushes the fact to the
   * back of the queue.
   */
  private async renderAuthorCard(cardFile: TFile): Promise<void> {
    const body = this.scrollBody!;
    this.currentVariant = null;
    const card = body.createDiv({ cls: "iris-card iris-author-card" });
    this.currentCardEl = card;

    const titleEl = card.createDiv({ cls: "iris-author-title" });

    // A junk capture shouldn't cycle forever — delete it here. Two clicks so a
    // stray tap can't delete a fact.
    let deleteConfirming = false;
    let deleteResetTimer = 0;
    const deleteFact = async (btn: HTMLButtonElement) => {
      if (!deleteConfirming) {
        deleteConfirming = true;
        btn.setText("Confirm delete");
        btn.addClass("iris-author-confirm");
        deleteResetTimer = window.setTimeout(() => {
          deleteConfirming = false;
          btn.setText("Delete");
          btn.removeClass("iris-author-confirm");
        }, 3000);
        return;
      }
      window.clearTimeout(deleteResetTimer);
      await this.app.fileManager.trashFile(cardFile);
      new Notice("Fact moved to trash.");
      this.plugin.qaCache.delete(cardFile.path);
      this.clearCommit(cardFile.path);
      this.dueCards.shift();
      card.remove();
      this.plugin.updateBadge();
      await this.showNextCard();
    };

    let factBody = "";
    let variants: QAVariant[] = [];
    try {
      const parsed = await getParsedCached(this.app, cardFile);
      factBody = parsed.body;
      variants = parsed.variants;
    } catch { /* body and variants stay empty */ }
    // A card lands here with questions when none are reviewable: flagged for a
    // rewrite (the Too easy button, with no AI to do it) or all suspended.
    const flagged = variants.filter(v => v.rephrase && !v.suspended);
    // The "(Context: …)" breadcrumb is separated from the fact itself: it
    // orients you no matter which type is selected, while the sentence below
    // it is what Cloze takes over.
    const isContext = (l: string) => /^\s*\(Context:/i.test(l);
    const contextLines = factBody.split("\n").filter(isContext);
    const factRest = factBody.split("\n").filter(l => !isContext(l)).join("\n").trim();
    const seedText = factSentence(factRest);
    // A fact that's only an image starts as an occlusion card on that image.
    const imagePath = factImagePath(factRest);
    const seedImage = (imagePath && this.app.metadataCache.getFirstLinkpathDest(imagePath, cardFile.path)) || undefined;
    // With no fact text, an existing question is the only record of what the
    // card is about — show one so there's something to write from. The
    // flagged one first: it's the question being replaced.
    let example: string | null = null;
    if (!factRest) {
      for (const v of [...flagged, ...variants.filter(v => !flagged.includes(v))]) {
        example = variantFactText(this.app, this.plugin, v);
        if (example) break;
      }
    }
    titleEl.setText(
      flagged.length > 0 ? "Write a replacement question"
      : variants.length > 0 ? "Write a new question"
      : "Write a question");
    if (contextLines.length > 0) {
      const ctxEl = card.createDiv({ cls: "iris-author-context" });
      await MarkdownRenderer.render(this.app, contextLines.join("\n"), ctxEl, cardFile.path, this);
    }
    let factEl: HTMLElement | null = null;
    if (factRest) {
      factEl = card.createDiv({ cls: "iris-author-fact" });
      await MarkdownRenderer.render(this.app, factRest, factEl, cardFile.path, this);
    } else if (example) {
      const exEl = card.createDiv({ cls: "iris-author-fact iris-author-example" });
      exEl.createDiv({ cls: "iris-author-example-label", text: flagged.length > 0 ? "Question to replace" : "Existing question" });
      const exBody = exEl.createDiv();
      await MarkdownRenderer.render(this.app, example, exBody, cardFile.path, this);
    }

    buildCardAuthorForm(card, {
      app: this.app,
      plugin: this.plugin,
      initialTypeId: seedImage ? "occlusion" : this.plugin.settings.authorLastType,
      onTypeChange: (id) => {
        // Opening on an image's occlusion form isn't a choice worth remembering.
        if (!(seedImage && id === "occlusion")) void this.plugin.updateSetting("authorLastType", id);
        // Cloze shows the fact's own sentence as its editable surface, so the
        // rendered fact above it would be the same sentence twice. Only hide it
        // when it really is just that sentence — a fact that also carries an
        // image keeps its block, since the image isn't in the cloze surface.
        // Occlusion likewise shows the fact's image itself.
        factEl?.toggleClass("iris-hidden",
          (id === "cloze" && factRest === seedText) || (id === "occlusion" && !!seedImage));
      },
      // The fact's own sentence, minus the "(Context: …)" breadcrumb, so a
      // Cloze starts as the fact itself rather than an empty box.
      seedText,
      seedImage,
      extraActions: [
        { label: "Later", onClick: () => this.goForward() },
        { label: "Delete", onClick: deleteFact },
      ],
      onSave: async (authored) => {
        await this.plugin.cardStore.updateVariants(cardFile, (vs) => { vs.push(authored.variant); });
        invalidateParsedCache(cardFile.path);
        this.plugin.qaCache.delete(cardFile.path);
        this.clearCommit(cardFile.path);
        card.remove();
        // On to the next fact to write. The new card is due straight away, so
        // it comes up in your next review, not here.
        this.dueCards.shift();
        this.updateCardNavButtons();
        await this.showNextCard();
      },
    });

    // The title sits at the top of the pane, so there's nothing to centre.
    this.scrollAnimId++;
    body.scrollTop = 0;
  }

  private getOrCreateAudioCtx(): AudioContext {
    if (!this.audioCtx) {
      const Ctx = (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext);
      this.audioCtx = new Ctx();
    }
    return this.audioCtx;
  }

  playFeedback(correct: boolean, record?: boolean): void {
    if (this.plugin.settings.soundFeedback) {
      playFeedbackSound(this.getOrCreateAudioCtx(), correct);
    }

    if (this.plugin.settings.flashFeedback) {
      const flash = this.contentEl.createDiv({ cls: "iris-flash" });
      flash.addClass(record ? "iris-flash-record" : correct ? "iris-flash-correct" : "iris-flash-incorrect");
      setTimeout(() => flash.remove(), 500);
    }

    if (record && this.currentCardEl) {
      const icon = this.currentCardEl.createDiv({ cls: "iris-record-icon" });
      setIcon(icon, "zap");
      setTimeout(() => icon.remove(), 500);
    }
  }

  /**
   * Freeze the current card as answered — disable interactions, keep the answer
   * visible. The card is replaced as soon as the next one renders; this covers
   * the window while the review is still being written to disk.
   */
  private freezeCurrentCard(): void {
    if (!this.currentCardEl) return;
    this.currentCardEl.addClass("iris-card-answered");
    // Reveal answer in manual mode
    this.currentCardEl.querySelectorAll(".iris-answer").forEach(el => el.removeClass("iris-hidden"));
    // Remove elements that no longer apply
    this.currentCardEl.querySelectorAll(".iris-actions, .iris-show-btn").forEach(el => el.remove());
    this.currentCardEl.querySelectorAll<HTMLInputElement>(".iris-answer-input").forEach(el => { el.disabled = true; });
  }

  /** Shared post-rating queue advance: rotate (infinite) or drop the head,
   * optionally bury the rated fact's siblings, then show what's next. */
  private async advanceAfterRate(buryFor?: TFile): Promise<void> {
    if (this.dueCards[0]) this.backStack.push(this.dueCards[0]);
    this.forwardStack = [];
    this.revisitKey = null;

    if (this.infiniteMode) {
      const item = this.dueCards.shift();
      if (item) this.dueCards.push(item);
      if (this.dueCards.length === 0) {
        this.shownVariants.clear();
        await this.loadDueCards();
        return;
      }
    } else {
      this.dueCards.shift();
    }

    if (buryFor) this.burySiblings(buryFor);
    this.plugin.updateBadge();
    await this.showNextCard();
  }

  async rateCard(file: TFile, correct: boolean, userAnswer?: string, questionShown?: string, elapsedMs?: number, gapTerm?: string, grade?: number): Promise<void> {
    // Marking can finish after the card has been stepped away from.
    if (this.queueBusy || this.currentItem?.file.path !== file.path) return;
    this.queueBusy = true;
    try {
      await this.recordAndAdvance(file, correct, userAnswer, questionShown, elapsedMs, gapTerm, grade);
    } finally {
      this.queueBusy = false;
      this.updateCardNavButtons();
    }
  }

  /**
   * "Too easy": the answer came without real recall, from the wording or by
   * reflex. That says nothing about the memory, so no review is recorded and
   * the card stays due. The question is flagged and rewritten harder, and the
   * card goes to the back of the queue to be asked again.
   */
  async tooEasy(file: TFile, variant: QAVariant): Promise<void> {
    if (this.queueBusy || this.currentItem?.file.path !== file.path) return;
    this.queueBusy = true;
    try {
      this.freezeCurrentCard();
      this.renderStateCache.delete(file.path + "\0" + variant.question);
      try {
        // The flag outlives the session, so the rewrite still happens later if
        // it fails now or AI is off.
        await this.plugin.cardStore.flagRephrase(file, variant.question);
        void this.plugin.pregen.rephraseVariant(file, variant.question);
      } catch (e) {
        console.error("[iris-cards] failed to flag question", file.path, e);
        new Notice(`Couldn't flag this question — ${file.basename} may be malformed.\nRun "Check card health" to see the details.`, 8000);
      }
      this.plugin.qaCache.delete(file.path);
      this.clearCommit(file.path);
      // Infinite mode sends every card to the back anyway.
      if (!this.infiniteMode && this.dueCards[0]) this.dueCards.push(this.dueCards[0]);
      await this.advanceAfterRate();
    } finally {
      this.queueBusy = false;
      this.updateCardNavButtons();
    }
  }

  private async recordAndAdvance(file: TFile, correct: boolean, userAnswer?: string, questionShown?: string, elapsedMs?: number, gapTerm?: string, grade?: number): Promise<void> {
    this.freezeCurrentCard();

    this.plugin.qaCache.delete(file.path);
    this.clearCommit(file.path);
    if (questionShown) this.renderStateCache.delete(file.path + "\0" + questionShown);

    // Skip recording only when the user peeked (not a genuine review). Infinite
    // mode records like any review: FSRS discounts early reviews itself, so
    // cramming gains little stability while the extra data still sharpens it.
    if (!this.peekedAnswer) {
      try {
        await this.plugin.cardStore.recordReview(file, correct, questionShown, userAnswer, elapsedMs, gapTerm, grade, this.plugin.settings.cardsFolder, this.plugin.settings.desiredRetention);
        this.reviewedKeys.add(file.path);
        for (const other of this.plugin.reviewViews) {
          if (other !== this) other.handleExternalRate(file);
        }
      } catch (e) {
        // A card that can't be written — unparseable frontmatter after a sync
        // conflict merged two copies of it, a permissions problem — used to end
        // the session: the throw escaped before the queue advanced, leaving the
        // answered card frozen with its buttons already stripped and no way
        // forward. It came back due next session and froze again. Name the file
        // and move on; one bad card must not be able to stop a review.
        console.error("[iris-cards] failed to record review", file.path, e);
        new Notice(`Couldn't record this review — ${file.basename} may be malformed. Skipping it.\nRun "Check card health" to see the details.`, 8000);
      }
    }

    this.finishedKeys.add(file.path);
    await this.advanceAfterRate(file);
  }

  private burySiblings(reviewedFile: TFile): void {
    const cache = this.app.metadataCache.getFileCache(reviewedFile);
    const parentNote = getParentNoteName(cache?.frontmatter);
    if (!parentNote) return;
    // The item now at position 0 is the committed next (rateCard shifted the
    // rated one off before calling us) — its question is already
    // pregenerated, so never bury it, even when it's a sibling of the card
    // just rated.
    const head = this.dueCards.slice(0, 1);
    const others: ReviewItem[] = [];
    const siblings: ReviewItem[] = [];
    for (const item of this.dueCards.slice(1)) {
      const fm = this.app.metadataCache.getFileCache(item.file)?.frontmatter;
      if (getParentNoteName(fm) === parentNote) {
        siblings.push(item);
      } else {
        others.push(item);
      }
    }
    if (siblings.length > 0 && others.length > 0) {
      this.dueCards = [...head, ...others, ...siblings];
    }
  }

  /** Another ReviewView just recorded a review for this file — drop it from our queue. */
  async handleExternalRate(file: TFile): Promise<void> {
    this.plugin.qaCache.delete(file.path);
    this.clearCommit(file.path);
    const idx = this.dueCards.findIndex(i => i.file.path === file.path);
    if (idx === -1) return;
    if (idx === 0 && this.currentItem && this.currentItem.file.path === file.path) {
      this.dueCards.shift();
      this.plugin.updateBadge();
      await this.showNextCard();
    } else {
      this.dueCards.splice(idx, 1);
      this.updateProgress();
      this.plugin.updateBadge();
    }
  }
}

/** Obsidian hides an aria-label tooltip on mouseleave, which never fires when
 *  the hovered button is removed — so drop any tooltip left by the old card. */
function clearHoverTooltips(el: HTMLElement): void {
  const doc = el.ownerDocument;
  doc.querySelectorAll(".tooltip").forEach((t) => t.remove());
}
