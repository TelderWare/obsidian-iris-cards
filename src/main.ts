import {
  Notice,
  Plugin,
  TFile,
  TFolder,
  WorkspaceLeaf,
} from "obsidian";
import { IrisCardsSettingTab, DEFAULT_SETTINGS, FSRS_MIN_SAMPLES, FSRS_AUTO_REFIT_NEW_SAMPLES, MARKING_MODELS } from "./settings";
import type { IrisCardsSettings } from "./settings";
import { ReviewView, VIEW_TYPE_REVIEW, type ReviewScope } from "./review/review-view";
import { openCardLibrary } from "./review/card-library";
import { filterAskable, limitNewCards } from "./review/askable";
import { AudioReviewView, VIEW_TYPE_AUDIO } from "./review/audio-view";
import { activeModuleFilter, estimateDueMinutes, getDueCards, getParentNoteName, setFSRSWeights } from "./scheduler";
import { collectCardLogs, countSamples, optimizeFSRS } from "./fsrs-optimizer";
import { CardStore } from "./card-store";
import { type QAVariant } from "./types/exercises";
import { setRelayApp } from "./api/client";
import { encryptSecret, decryptSecret } from "./commands/utils";
import { PregenManager } from "./commands/pregeneration";
import { makeFlashcard, createImageOcclusionCard, createCardManually } from "./commands/note-creation";
import { checkAndRepairDueDates } from "./commands/due-date-audit";
import { groupCards } from "./commands/group-cards";
import { openStyleNote } from "./agent/style";
import { aiEnabled, jevMarkingEnabled } from "./ai";
import { configureJev } from "./api/jev";
import { syncFlashcardTask } from "./tasks-bridge";
import { hideKeysInElegance } from "./elegance";

const HOTKEYS_PATH = ".obsidian/hotkeys.json";

export default class IrisCardsPlugin extends Plugin {
  settings: IrisCardsSettings = DEFAULT_SETTINGS;
  qaCache: Map<string, Promise<QAVariant[]>> = new Map();
  cardStore!: CardStore;
  pregen!: PregenManager;
  reviewViews: Set<ReviewView> = new Set();
  private ribbonIconEl: HTMLElement | null = null;
  private badgeEl: HTMLElement | null = null;
  private badgeUpdateId = 0;

  async onload(): Promise<void> {
    await this.loadSettings();
    setRelayApp(this.app);
    this.cardStore = new CardStore(this.app);
    this.pregen = new PregenManager(this);
    await this.configureHotkeys();

    this.registerView(
      VIEW_TYPE_REVIEW,
      (leaf: WorkspaceLeaf) => new ReviewView(leaf, this),
    );

    this.registerView(
      VIEW_TYPE_AUDIO,
      (leaf: WorkspaceLeaf) => new AudioReviewView(leaf, this),
    );

    this.addCommand({
      id: "make-flashcard",
      name: "Make flashcard",
      // From the editor it captures the selection (or, with nothing selected,
      // opens the card form); anywhere else it opens the card form.
      callback: () => {
        const ed = this.app.workspace.activeEditor;
        if (ed?.editor) void makeFlashcard(this, ed.editor, ed);
        else createCardManually(this);
      },
    });

    this.addCommand({
      id: "open-review",
      name: "Review due cards",
      callback: () => this.activateReviewView(),
    });

    // Writing questions is its own session, apart from review: review skips
    // facts that have no questions, and this is where you write them.
    this.addCommand({
      id: "write-questions",
      name: "Write questions by hand",
      icon: "pencil",
      callback: async () => {
        await this.activateReviewView();
        const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW)[0];
        if (leaf?.view instanceof ReviewView) await leaf.view.startWritingQuestions();
      },
    });

    this.addCommand({
      id: "open-card-library",
      name: "Open card library",
      callback: () => openCardLibrary(this),
    });

    // Audio-only review is its own process (experimental) — a separate view,
    // not a toggle inside the visual review.
    this.addCommand({
      id: "open-audio-review",
      name: "Audio review",
      icon: "headphones",
      checkCallback: (checking: boolean) => {
        if (!this.settings.experimentalMode) return false;
        if (!checking) void this.activateAudioReview();
        return true;
      },
    });

    this.addCommand({
      id: "review-note-cards",
      name: "Review cards from this note",
      checkCallback: (checking: boolean) => {
        const note = this.activeNoteName();
        if (!note || !this.noteHasCards(note)) return false;
        if (!checking) void this.activateNoteReview(note);
        return true;
      },
    });

    this.addCommand({
      id: "create-image-occlusion-card",
      name: "Create image occlusion card",
      callback: () => createImageOcclusionCard(this),
    });

    this.addCommand({
      id: "write-missing-cards",
      name: "Write cards for facts without any",
      callback: async () => {
        if (!aiEnabled(this)) {
          new Notice("Turn on AI features and add an API key first.");
          return;
        }
        const n = await this.pregen.queueFactsWithoutCards();
        new Notice(n === 0 ? "Every fact already has cards." : `Writing cards for ${n} fact${n === 1 ? "" : "s"} in the background.`);
      },
    });

    this.addCommand({
      id: "open-card-style",
      name: "Open card style note",
      callback: () => void openStyleNote(this),
    });

    this.addCommand({
      id: "check-due-dates",
      name: "Check card health",
      callback: () => void checkAndRepairDueDates(this),
    });

    this.ribbonIconEl = this.addRibbonIcon("loader", "Cards", () => {
      this.activateReviewView();
    });
    this.ribbonIconEl.addClass("iris-ribbon-icon");

    this.app.workspace.onLayoutReady(() => {
      this.updateBadge();
      // The sweeps below read every card, and none is urgent: wait until
      // Obsidian and the other plugins have finished starting.
      const startupWork = window.setTimeout(() => this.runStartupSweeps(), 5_000);
      this.register(() => window.clearTimeout(startupWork));
    });

    const invalidateCache = (file: unknown) => { if (file instanceof TFile) this.qaCache.delete(file.path); };
    this.registerEvent(this.app.vault.on("modify", invalidateCache));
    this.registerEvent(this.app.vault.on("delete", invalidateCache));
    // Blocked notes are kept by path: follow a blocked note when it's renamed.
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      const i = this.settings.reviewBlockedNotes.indexOf(oldPath);
      if (i < 0) return;
      this.settings.reviewBlockedNotes[i] = file.path;
      void this.saveSettings();
    }));

    // Right-click in the file explorer (and other file menus): start a
    // filtered practice review of the note's, folder's, or card's cards.
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      const cardsFolder = this.settings.cardsFolder.trim() || "Iris Cards";
      if (file instanceof TFile && file.extension === "md") {
        if (file.path.startsWith(cardsFolder + "/")) {
          menu.addItem(item => item
            .setTitle("Review this card")
            .setIcon("loader")
            .onClick(() => void this.activateCardReview(file.path)));
          menu.addItem(item => item
            .setTitle("Add to group…")
            .setIcon("layers")
            .onClick(() => groupCards(this, [file])));
        } else if (this.noteHasCards(file.basename)) {
          menu.addItem(item => item
            .setTitle("Review cards from this note")
            .setIcon("loader")
            .onClick(() => void this.activateNoteReview(file.basename)));
        }
      } else if (file instanceof TFolder && !file.isRoot() && file.path !== cardsFolder) {
        if (this.folderHasCards(file.path)) {
          menu.addItem(item => item
            .setTitle("Review cards from this folder")
            .setIcon("loader")
            .onClick(() => void this.activateFolderReview(file.path)));
        }
      }
    }));

    // Multi-select in the file explorer: group several cards at once, in the
    // order they're listed.
    this.registerEvent(this.app.workspace.on("files-menu", (menu, files) => {
      const cardsFolder = this.settings.cardsFolder.trim() || "Iris Cards";
      const cards = files.filter((f): f is TFile =>
        f instanceof TFile && f.extension === "md" && f.path.startsWith(cardsFolder + "/"));
      if (cards.length < 2) return;
      menu.addItem(item => item
        .setTitle(`Group ${cards.length} cards…`)
        .setIcon("layers")
        .onClick(() => groupCards(this, cards)));
    }));

    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      const folder = this.settings.cardsFolder.trim() || "Iris Cards";
      if (file.path.startsWith(folder + "/")) {
        this.updateBadge();
      } else if (file.extension === "md") {
        // Cards inherit tags live from their parent note — resync this
        // note's children once its metadata settles.
        this.scheduleTagSync(file.basename);
      }
    }));

    this.registerInterval(
      window.setInterval(() => {
        this.updateBadge();
        this.pregen.pregenerateAll();
      }, 300000),
    );

    this.addSettingTab(new IrisCardsSettingTab(this.app, this));
  }

  private async configureHotkeys(): Promise<void> {
    if (this.settings.hotkeysConfiguredV4) return;
    try {
      const adapter = this.app.vault.adapter;
      let hotkeys: Record<string, unknown[]> = {};
      if (await adapter.exists(HOTKEYS_PATH)) {
        hotkeys = JSON.parse(await adapter.read(HOTKEYS_PATH));
      }

      // Drop orphaned bindings from previous versions (command moved to
      // iris-editor; memorize-selection / capture-selection renamed to
      // make-flashcard).
      delete hotkeys["iris-cards:create-iris-cards-note"];
      delete hotkeys["iris-cards:memorize-selection"];
      delete hotkeys["iris-cards:capture-selection"];

      const irisBindings: Array<{ modifiers: string[]; key: string }> = [
        { modifiers: ["Mod"], key: "N" },
        { modifiers: ["Mod"], key: "M" },
      ];
      const keepKey = (cmd: string) =>
        cmd === "iris-editor:create-note" || cmd === "iris-cards:make-flashcard";
      for (const [cmd, bindings] of Object.entries(hotkeys)) {
        if (keepKey(cmd)) continue;
        if (!Array.isArray(bindings)) continue;
        hotkeys[cmd] = bindings.filter((b: any) =>
          !irisBindings.some(lb =>
            lb.key === b.key &&
            Array.isArray(b.modifiers) &&
            lb.modifiers.length === b.modifiers.length &&
            lb.modifiers.every((m: string) => b.modifiers.includes(m)),
          ),
        );
      }

      hotkeys["file-explorer:new-file"] = [];
      hotkeys["iris-editor:create-note"] = [{ modifiers: ["Mod"], key: "N" }];
      hotkeys["iris-cards:make-flashcard"] = [{ modifiers: ["Mod"], key: "M" }];

      await adapter.write(HOTKEYS_PATH, JSON.stringify(hotkeys, null, 2));
      this.settings.hotkeysConfiguredV4 = true;
      await this.saveSettings();
    } catch {
      // Non-fatal: hotkeys can be configured manually
    }
  }

  /** Background upkeep run once per start-up, after things have settled. */
  private runStartupSweeps(): void {
    void this.pregen.pregenerateAll().then(() => this.pregen.queueFactsWithoutCards());
    void this.backfillDisplayTitlesOnce();
    void this.hideCardKeysInElegance();
    this.maybeAutoOptimizeFSRS();
    // Clear leftovers older versions wrote into card files, including any
    // an older copy of the plugin wrote on another device.
    void this.cardStore.cleanOldCardData(this.settings.cardsFolder)
      .catch(e => console.error("[iris-cards] clearing old card data failed", e));
    // Catch up on parent-note tag changes made while the plugin was off.
    void this.cardStore.syncInheritedTags(this.settings.cardsFolder);
    this.scheduleEmptyNoteSweep();
    // Closing a tab is when an abandoned empty note stops being "open", so
    // that's when to look again. Also on a slow timer, for ones that age
    // past the one-minute grace without any tab ever changing.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleEmptyNoteSweep()));
    this.registerInterval(window.setInterval(() => this.scheduleEmptyNoteSweep(), 5 * 60_000));
  }

  private emptySweepTimer: number | null = null;

  /** Debounced CardStore.trashEmptyNotes — layout-change fires in bursts. */
  private scheduleEmptyNoteSweep(): void {
    if (this.emptySweepTimer != null) window.clearTimeout(this.emptySweepTimer);
    this.emptySweepTimer = window.setTimeout(async () => {
      this.emptySweepTimer = null;
      try {
        const trashed = await this.cardStore.trashEmptyNotes(this.settings.cardsFolder);
        if (trashed.length > 0) {
          new Notice(trashed.length === 1
            ? `Moved the empty note "${trashed[0]}" out of the cards folder to the trash.`
            : `Moved ${trashed.length} empty notes out of the cards folder to the trash.`);
        }
      } catch (e) {
        console.error("[iris-cards] empty-note sweep failed", e);
      }
    }, 1000);
  }

  private tagSyncTimers = new Map<string, number>();

  /** Debounced per-note tag resync — note edits fire `changed` in bursts. */
  private scheduleTagSync(parentName: string): void {
    window.clearTimeout(this.tagSyncTimers.get(parentName));
    this.tagSyncTimers.set(parentName, window.setTimeout(() => {
      this.tagSyncTimers.delete(parentName);
      void this.cardStore.syncInheritedTags(this.settings.cardsFolder, parentName);
    }, 500));
  }

  /** Ask Elegance to hide the card properties only the plugin reads. */
  private async hideCardKeysInElegance(): Promise<void> {
    try {
      const offered = await hideKeysInElegance(this.app, this.settings.eleganceHiddenKeys);
      if (offered && offered.length > 0) {
        this.settings.eleganceHiddenKeys = [...this.settings.eleganceHiddenKeys, ...offered];
        await this.saveSettings();
      }
    } catch (e) {
      console.error("[iris-cards] adding hidden properties to Elegance failed", e);
    }
  }

  private async backfillDisplayTitlesOnce(): Promise<void> {
    if (this.settings.displayTitleBackfillV1) return;
    try {
      await this.cardStore.backfillDisplayTitles(this.settings.cardsFolder);
      this.settings.displayTitleBackfillV1 = true;
      await this.saveSettings();
    } catch (e) {
      console.error("[iris-cards] displayTitle backfill failed", e);
    }
  }

  fsrsOptimizing = false;

  /** Fire a quiet background re-fit on load once enough new reviews have
   * accumulated since the last fit. No-op when disabled, below the minimum, or
   * when the delta since the last fit is too small to be worth a refit. */
  private maybeAutoOptimizeFSRS(): void {
    if (!this.settings.fsrsAutoOptimize) return;
    const cards = collectCardLogs(this.app, this.settings.cardsFolder);
    const samples = countSamples(cards);
    if (samples < FSRS_MIN_SAMPLES) return;
    const lastFit = this.settings.fsrsFitSamples ?? 0;
    if (samples - lastFit < FSRS_AUTO_REFIT_NEW_SAMPLES) return;
    void this.optimizeFSRSWeights();
  }

  /** Fit FSRS weights to the review log in the background, quietly. */
  private async optimizeFSRSWeights(): Promise<void> {
    if (this.fsrsOptimizing) return;
    const cards = collectCardLogs(this.app, this.settings.cardsFolder);
    const samples = countSamples(cards);
    if (samples < FSRS_MIN_SAMPLES) return;
    this.fsrsOptimizing = true;
    try {
      const result = await optimizeFSRS(cards);
      this.settings.fsrsWeights = result.weights;
      this.settings.fsrsFitLoss = result.loss;
      this.settings.fsrsFitBaselineLoss = result.baselineLoss;
      this.settings.fsrsFitDate = new Date().toISOString();
      this.settings.fsrsFitSamples = result.samples;
      await this.saveSettings();
      setFSRSWeights(result.weights);
      this.updateBadge();
    } catch (e) {
      console.error("[iris-cards] FSRS optimize failed", e);
    } finally {
      this.fsrsOptimizing = false;
    }
  }

  onunload(): void {
    this.badgeUpdateId++; // drop a badge update still in progress
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_REVIEW);
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_AUDIO);
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) ?? {};
    // Only known settings: keys from removed features are dropped, and go
    // from data.json the next time settings are saved.
    const known = Object.fromEntries(Object.entries(data).filter(([k]) => k in DEFAULT_SETTINGS));
    this.settings = Object.assign({}, DEFAULT_SETTINGS, known);
    this.settings.desiredRetention = Math.max(0.70, Math.min(0.97, this.settings.desiredRetention));
    const npd = Math.floor(Number(this.settings.newCardsPerDay));
    this.settings.newCardsPerDay = isFinite(npd) && npd >= 0 ? npd : DEFAULT_SETTINGS.newCardsPerDay;
    if (!MARKING_MODELS.includes(this.settings.claudeModel)) this.settings.claudeModel = DEFAULT_SETTINGS.claudeModel;
    if (this.settings.anthropicApiKey) {
      this.settings.anthropicApiKey = decryptSecret(this.settings.anthropicApiKey);
    }
    if (this.settings.elevenLabsApiKey) {
      this.settings.elevenLabsApiKey = decryptSecret(this.settings.elevenLabsApiKey);
    }
    if (this.settings.typesafeApiKey) {
      this.settings.typesafeApiKey = decryptSecret(this.settings.typesafeApiKey);
    }
    setFSRSWeights(this.settings.fsrsWeights);
    this.syncMarker();
  }

  /** Point the marking code at Jev when it's the chosen marker, else clear it. */
  private syncMarker(): void {
    configureJev(jevMarkingEnabled(this) ? this.settings.typesafeApiKey : "");
  }

  async saveSettings(): Promise<void> {
    const toSave = { ...this.settings };
    if (toSave.anthropicApiKey && !toSave.anthropicApiKey.startsWith("enc:")) {
      toSave.anthropicApiKey = encryptSecret(toSave.anthropicApiKey);
    }
    if (toSave.elevenLabsApiKey && !toSave.elevenLabsApiKey.startsWith("enc:")) {
      toSave.elevenLabsApiKey = encryptSecret(toSave.elevenLabsApiKey);
    }
    if (toSave.typesafeApiKey && !toSave.typesafeApiKey.startsWith("enc:")) {
      toSave.typesafeApiKey = encryptSecret(toSave.typesafeApiKey);
    }
    this.syncMarker();
    await this.saveData(toSave);
  }

  async updateSetting<K extends keyof IrisCardsSettings>(key: K, value: IrisCardsSettings[K]): Promise<void> {
    this.settings[key] = value;
    await this.saveSettings();
  }

  updateBadge(): void {
    void this.refreshBadge();
  }

  /** Count what review would actually ask: due cards that have a question. */
  private async refreshBadge(): Promise<void> {
    const id = ++this.badgeUpdateId;
    const mf = activeModuleFilter(this.app, this.settings.cardsFolder, this.settings.reviewModuleFilter);
    const due = getDueCards(this.app, this.settings.cardsFolder, 0, mf, this.settings.desiredRetention, undefined, new Set(this.settings.reviewBlockedNotes));
    const typeFilter = new Set(this.settings.reviewTypeFilter);
    const askable = await filterAskable(this, due, typeFilter);
    const count = (await limitNewCards(this, askable, typeFilter)).length;
    // A later update started while the cards were being read: it has the newer count.
    if (id !== this.badgeUpdateId) return;
    const pos = this.settings.badgePosition;
    syncFlashcardTask(this.app, count, estimateDueMinutes(this.app, this.settings.cardsFolder, count, mf));
    if (!this.ribbonIconEl) return;
    if (pos !== "off" && count > 0) {
      if (!this.badgeEl) {
        this.badgeEl = this.ribbonIconEl.createSpan({ cls: "iris-badge" });
      }
      this.badgeEl.className = `iris-badge iris-badge-${pos}`;
      this.badgeEl.setText(count > 99 ? "99+" : String(count));
      this.badgeEl.style.display = "";
    } else if (this.badgeEl) {
      this.badgeEl.style.display = "none";
    }
  }

  async activateReviewView(): Promise<{ reused: boolean }> {
    // A tab left over from before the plugin was reloaded still reports this
    // view type, but holds Obsidian's "plugin has gone away" placeholder.
    // Reuse only a live review; rebuild a stale tab in place.
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW);
    const live = existing.find(l => l.view instanceof ReviewView);
    if (live) {
      this.app.workspace.revealLeaf(live);
      return { reused: true };
    }
    const leaf = existing[0] ?? this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_REVIEW, active: true });
    this.app.workspace.revealLeaf(leaf);
    return { reused: false };
  }

  async activateAudioReview(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_AUDIO);
    const live = existing.find(l => l.view instanceof AudioReviewView);
    if (live) {
      this.app.workspace.revealLeaf(live);
      return;
    }
    const leaf = existing[0] ?? this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_AUDIO, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  /** Iterate the markdown files in the cards folder. */
  private *cardFiles(): Generator<TFile> {
    const folder = this.app.vault.getAbstractFileByPath(this.settings.cardsFolder.trim() || "Iris Cards");
    if (!(folder instanceof TFolder)) return;
    for (const c of folder.children) {
      if (c instanceof TFile && c.extension === "md") yield c;
    }
  }

  private noteHasCards(noteName: string): boolean {
    for (const c of this.cardFiles()) {
      const fm = this.app.metadataCache.getFileCache(c)?.frontmatter;
      if (getParentNoteName(fm) === noteName) return true;
    }
    return false;
  }

  private folderHasCards(folderPath: string): boolean {
    for (const c of this.cardFiles()) {
      const parent = getParentNoteName(this.app.metadataCache.getFileCache(c)?.frontmatter);
      if (!parent) continue;
      const dest = this.app.metadataCache.getFirstLinkpathDest(parent, c.path);
      if (dest && dest.path.startsWith(folderPath + "/")) return true;
    }
    return false;
  }

  /** Open the review view scoped to a subset of cards, in infinite mode so the
   * whole scope is available regardless of what's due. */
  private async activateScopedReview(scope: ReviewScope): Promise<void> {
    await this.activateReviewView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW)[0];
    if (!leaf) return;
    const view = leaf.view as ReviewView;
    view.infiniteMode = true;
    await view.setScope(scope);
  }

  /** The note whose cards a note command acts on: the active note, or — when
   * a card is open — the card's parent note. */
  private activeNoteName(): string | undefined {
    const file = this.app.workspace.getActiveFile();
    if (!file) return undefined;
    const cardsFolder = this.settings.cardsFolder.trim() || "Iris Cards";
    if (file.path.startsWith(cardsFolder + "/")) {
      return getParentNoteName(this.app.metadataCache.getFileCache(file)?.frontmatter);
    }
    return file.basename;
  }

  /** Review every card from a note once, due or not, in the order they were
   * written. The end screen offers to keep practising them. */
  async activateNoteReview(noteName: string): Promise<void> {
    await this.activateReviewView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW)[0];
    if (!leaf) return;
    const view = leaf.view as ReviewView;
    view.infiniteMode = false;
    await view.setScope({ kind: "note", value: noteName, label: noteName, runThrough: true });
  }

  /** Practice-review a single card (from its file menu). */
  async activateCardReview(path: string): Promise<void> {
    const fm = this.app.metadataCache.getCache(path)?.frontmatter;
    const label = typeof fm?.["displayTitle"] === "string" && fm["displayTitle"].trim()
      ? fm["displayTitle"].trim()
      : path.split("/").pop() ?? path;
    await this.activateScopedReview({ kind: "card", value: path, label });
  }

  /** Review every card whose inherited tags include `tag` (nested tags match).
   * Called by Iris Nav's tag explorer via the plugin registry. */
  async activateTagReview(tag: string): Promise<void> {
    const clean = tag.replace(/^#/, "");
    await this.activateScopedReview({ kind: "tag", value: clean, label: `#${clean}` });
  }

  /** Review every card whose parent note lives under `folderPath`. */
  async activateFolderReview(folderPath: string): Promise<void> {
    await this.activateScopedReview({ kind: "folder", value: folderPath, label: folderPath.split("/").pop() ?? folderPath });
  }
}
