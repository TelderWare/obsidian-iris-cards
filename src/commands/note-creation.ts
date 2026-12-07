import { Editor, Keymap, MarkdownView, MarkdownFileInfo, Modal, TFile, Notice } from "obsidian";
import { stripMarkdown } from "./utils";
import type IrisCardsPlugin from "../main";
import { ImageOcclusionEditor } from "../widgets/image-occlusion-editor";
import { ImageSuggestModal, IMAGE_EXTS } from "../widgets/image-suggest";
import { encodeImageOcclusion, extractImagePath, type OcclusionRegion } from "../types/image-occlusion";
import { buildQABlock, parseQABlock } from "../types/qa-block";
import { buildCardAuthorForm, type AuthoredCard } from "../review/card-author";
import { getGroupOrders, getParentNoteName } from "../scheduler";
import { previewCapture, type PlannedCard } from "./capture-preview";
import { aiEnabled } from "../ai";
import { writeCardsFor } from "../agent/run";
import { saveAgentCards, contextLineOf, AI_CARDS_KEY } from "../agent/save-cards";
import { recordFeedback } from "../agent/style";
import { isMarkdownTable, tableToFacts } from "../agent/table-facts";
import type { AgentResult } from "../agent/card-agent";

/** How many card links a toast lists before summarising the rest. */
const NOTICE_MAX_LINKS = 5;

/**
 * Toast about captured cards, with a link to each card file. Card files are
 * named by timestamp, so each link reads as the start of the card's own text.
 */
function notifyCards(
  plugin: IrisCardsPlugin,
  message: string,
  cards: { file: TFile; text: string }[],
): void {
  const notice = new Notice(message, 8000);
  for (const card of cards.slice(0, NOTICE_MAX_LINKS)) {
    const label = card.text.split("\n").map(l => l.trim()).find(Boolean) ?? card.file.basename;
    const link = notice.messageEl.createEl("a", {
      cls: "iris-notice-link",
      text: label.length > 60 ? label.slice(0, 59).trimEnd() + "…" : label,
      href: card.file.path,
    });
    link.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void plugin.app.workspace.getLeaf(Keymap.isModEvent(e)).openFile(card.file);
      notice.hide();
    });
  }
  if (cards.length > NOTICE_MAX_LINKS) {
    notice.messageEl.createDiv({ cls: "iris-notice-more", text: `and ${cards.length - NOTICE_MAX_LINKS} more` });
  }
}

function buildContextLine(plugin: IrisCardsPlugin, sourceFile: TFile, editor: Editor): string {
  const cache = plugin.app.metadataCache.getFileCache(sourceFile);
  const fm = cache?.frontmatter;
  const noteTitle = fm?.["displayTitle"] ?? fm?.["title"] ?? sourceFile.basename;

  const parts: string[] = [noteTitle];

  const headings = cache?.headings;
  if (headings && headings.length > 0) {
    const selLine = editor.getCursor("from").line;
    const ancestors: { level: number; heading: string }[] = [];
    for (const h of headings) {
      if (h.position.start.line >= selLine) break;
      while (ancestors.length > 0 && ancestors[ancestors.length - 1].level >= h.level) {
        ancestors.pop();
      }
      ancestors.push({ level: h.level, heading: h.heading });
    }
    for (const a of ancestors) {
      parts.push(a.heading);
    }
  }

  return `(Context: ${parts.join(", ")})`;
}

/** What makes two captures the same fact: their text, ignoring the context
 * breadcrumb, letter case and spacing. */
function factKey(body: string): string {
  return body
    .split("\n")
    .filter(l => !/^\s*\(Context:/i.test(l))
    .join(" ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * The cards already captured from `sourceFile`, by fact. Limited to that note:
 * the same words in another note can mean something else there, whereas the
 * same words twice from one note are a repeated capture.
 *
 * A card whose metadata hasn't been indexed yet is still read, so one captured
 * moments ago counts.
 */
async function capturedFacts(plugin: IrisCardsPlugin, cardsFolder: string, sourceFile: TFile | null): Promise<Map<string, TFile>> {
  const facts = new Map<string, TFile>();
  const prefix = cardsFolder + "/";
  const reads = plugin.app.vault.getMarkdownFiles()
    .filter(f => f.path.startsWith(prefix))
    .filter(f => {
      const fm = plugin.app.metadataCache.getFileCache(f)?.frontmatter;
      return !fm || getParentNoteName(fm) === sourceFile?.basename;
    })
    .map(async (f) => {
      try {
        const key = factKey(parseQABlock(await plugin.app.vault.cachedRead(f)).body);
        if (key) facts.set(key, f);
      } catch { /* an unreadable card can't be matched */ }
    });
  await Promise.all(reads);
  return facts;
}

/** Each capture finishes before the next starts, so a repeated press sees the
 * card the press before it made. */
let captureQueue: Promise<void> = Promise.resolve();

export function makeFlashcard(
  plugin: IrisCardsPlugin,
  editor: Editor,
  ctx: MarkdownView | MarkdownFileInfo,
): Promise<void> {
  // The editor is read now: by the queue's turn the selection may have moved.
  const capture = prepareCapture(plugin, editor, ctx);
  const run = captureQueue.then(capture);
  captureQueue = run.catch(() => {});
  return run;
}

const ALREADY_CAPTURED = "Already a card, so not saved again.";

function prepareCapture(
  plugin: IrisCardsPlugin,
  editor: Editor,
  ctx: MarkdownView | MarkdownFileInfo,
): () => Promise<void> {
  const sourceFile = ctx.file;
  const srcFm = sourceFile ? plugin.app.metadataCache.getFileCache(sourceFile)?.frontmatter : undefined;
  const source = sourceFile ? {
    file: sourceFile,
    module: srcFm?.["module"] ?? undefined,
    date: srcFm?.["date"] ?? undefined,
  } : undefined;

  // Image embed selected (or sitting under the cursor) → capture it as a fact,
  // like any other selection; its card gets written when the fact comes due.
  // Checked before the empty-selection guard because clicking an image in Live
  // Preview leaves getSelection() empty.
  const cardsFolder = plugin.settings.cardsFolder.trim() || "Iris Cards";
  const contextLine = sourceFile ? buildContextLine(plugin, sourceFile, editor) : "";

  const imageFile = findImageInSelection(plugin, editor, sourceFile);
  if (imageFile) {
    return async () => {
      const embed = `![[${imageFile.path}]]`;
      const existing = (await capturedFacts(plugin, cardsFolder, sourceFile)).get(factKey(embed));
      if (existing) {
        notifyCards(plugin, ALREADY_CAPTURED, [{ file: existing, text: imageFile.basename }]);
        return;
      }
      const newFile = await plugin.cardStore.createCard(cardsFolder, contextLine ? `${contextLine}\n\n${embed}` : embed, source);
      const ref = plugin.app.metadataCache.on("resolved", () => {
        plugin.app.metadataCache.offref(ref);
        plugin.updateBadge();
      });
      notifyCards(plugin, "Card saved.", [{ file: newFile, text: imageFile.basename }]);
    };
  }

  // Nothing selected → make a flashcard from scratch: open the authoring
  // modal instead. (The modal attaches to the active note the same way, so
  // parent-note/module wiring is identical.)
  const rawSelection = editor.getSelection().trim();
  if (!rawSelection) {
    return async () => createCardManually(plugin);
  }

  const selection = stripMarkdown(rawSelection);
  return () => captureSelection(plugin, rawSelection, selection, contextLine, cardsFolder, sourceFile, source);
}

async function captureSelection(
  plugin: IrisCardsPlugin,
  rawSelection: string,
  selection: string,
  contextLine: string,
  cardsFolder: string,
  sourceFile: TFile | null,
  source: { file: TFile; module?: string; date?: string } | undefined,
): Promise<void> {
  const cardBody = contextLine ? `${contextLine}\n\n${selection}` : selection;
  const captured = await capturedFacts(plugin, cardsFolder, sourceFile);

  const existing = captured.get(factKey(selection));
  if (existing) {
    notifyCards(plugin, ALREADY_CAPTURED, [{ file: existing, text: selection }]);
    return;
  }

  // A Markdown table, with AI on: Claude reads it as a list of standalone
  // facts, shown first. Each kept fact is saved as its own card, with its
  // questions written in the background. The preview takes a group name and
  // can fall back to keeping the table as one card. With AI off, a table is
  // saved as one fact like any other selection.
  if (aiEnabled(plugin) && isMarkdownTable(rawSelection)) {
    const reading = new Notice("Reading the table…", 0);
    let facts: string[];
    try {
      facts = await tableToFacts(plugin, rawSelection, contextLine);
    } catch (err) {
      console.error("[Iris] reading table failed", err);
      new Notice(`Couldn't read the table: ${(err as Error).message} Nothing was saved.`, 8000);
      return;
    } finally {
      reading.hide();
    }
    const result = await previewCapture(plugin.app, {
      source: { kind: "facts", facts },
      lookup: (text) => {
        const key = factKey(text);
        return { key, existing: captured.get(key) };
      },
      existingGroups: [...getGroupOrders(plugin.app, cardsFolder).keys()].sort(),
    });
    if (!result) return;
    if (result.mode === "cards") {
      await saveCards(plugin, result.cards, result.group, contextLine, cardsFolder, source);
      return;
    }
    // "Save as one card instead" → the plain path below.
  }

  // One fact. With AI on, the card writer drafts its cards now and they're
  // shown in the preview before anything is saved; without AI, the fact is
  // saved and its cards are written by hand in review.
  if (aiEnabled(plugin)) {
    await captureWithAgent(plugin, cardBody, selection, cardsFolder, sourceFile, source);
    return;
  }

  const newFile = await plugin.cardStore.createCard(cardsFolder, cardBody, source);
  refreshBadgeWhenIndexed(plugin);
  notifyCards(plugin, "Card saved.", [{ file: newFile, text: selection }]);
}

/**
 * Run the card writer on one fact and preview what it wrote. The toast shows
 * its progress; the preview lets cards be dropped, retried with a note, or the
 * fact kept with no cards. Closing the preview saves nothing. If the writer
 * fails outright, the fact is saved anyway so the capture isn't lost — the
 * background writer picks it up later.
 */
async function captureWithAgent(
  plugin: IrisCardsPlugin,
  cardBody: string,
  selection: string,
  cardsFolder: string,
  sourceFile: TFile | null,
  source: { file: TFile; module?: string; date?: string } | undefined,
): Promise<void> {
  const progress = new Notice("Writing cards…", 0);
  let result: AgentResult;
  try {
    result = await writeCardsFor(plugin, {
      fact: cardBody, mode: "capture", sourceFile,
      onProgress: (t) => progress.setMessage(t),
      relayPriority: 1,
    });
  } catch (err) {
    progress.hide();
    console.error("[Iris] card writer failed", err);
    const file = await plugin.cardStore.createCard(cardsFolder, cardBody, source);
    refreshBadgeWhenIndexed(plugin);
    notifyCards(plugin, `Fact saved, but the card writer failed (${(err as Error).message}). It will try again later.`, [{ file, text: selection }]);
    return;
  }
  progress.hide();

  const choice = await previewCapture(plugin.app, {
    source: {
      kind: "agent",
      fact: cardBody,
      result,
      retry: (note, previous) => writeCardsFor(plugin, {
        fact: cardBody, mode: "capture", sourceFile, retry: { note, previous }, relayPriority: 1,
      }),
    },
    lookup: (text) => ({ key: text }),
    existingGroups: [],
  });
  if (!choice || (choice.mode !== "agent" && choice.mode !== "fact-only")) return;

  void recordFeedback(plugin, [
    ...choice.rejected.map(c => ({ kind: "rejected" as const, type: c.variant.exerciseType, before: c.label })),
    ...choice.notes.map(note => ({ kind: "retry-note" as const, note })),
  ]);

  const file = await plugin.cardStore.createCard(cardsFolder, cardBody, source);
  if (choice.mode === "fact-only") {
    // Kept out of the background writer: its cards are to be written by hand.
    await plugin.app.fileManager.processFrontMatter(file, (fm) => { fm[AI_CARDS_KEY] = "off"; });
    refreshBadgeWhenIndexed(plugin);
    notifyCards(plugin, "Fact saved. Write its cards when it comes up in review.", [{ file, text: selection }]);
    return;
  }
  const files = await saveAgentCards(plugin, file, choice.kept, contextLineOf(cardBody), source);
  refreshBadgeWhenIndexed(plugin);
  const n = choice.kept.length;
  notifyCards(plugin, `${n} card${n === 1 ? "" : "s"} saved${files.length > 1 ? `, split into ${files.length} facts` : ""}.`,
    files.map(f => ({ file: f.file, text: f.unit })));
}

/**
 * Save the facts a table preview kept, each as its own card. The card writer
 * writes their questions in the background. In a group, all are reviewable at
 * once.
 */
async function saveCards(
  plugin: IrisCardsPlugin,
  cards: PlannedCard[],
  groupName: string | null,
  contextLine: string,
  cardsFolder: string,
  source: { file: TFile; module?: string; date?: string } | undefined,
): Promise<void> {
  let order = groupName ? (getGroupOrders(plugin.app, cardsFolder).get(groupName) ?? 0) : 0;
  const saved: { file: TFile; text: string }[] = [];
  for (const card of cards) {
    order++;
    const body = contextLine ? `${contextLine}\n\n${card.factText}` : card.factText;
    const group = groupName ? { name: groupName, order, waiting: false } : undefined;
    const file = await plugin.cardStore.createCard(cardsFolder, body, source, group);
    plugin.pregen.pregenerateQA(file, plugin.settings.anthropicApiKey);
    saved.push({ file, text: card.factText });
  }

  refreshBadgeWhenIndexed(plugin);
  const count = `${cards.length} card${cards.length === 1 ? "" : "s"}`;
  notifyCards(plugin, `${groupName ? `${count} saved to "${groupName}"` : `${count} saved`}. Writing their questions in the background.`, saved);
}

/** Update the ribbon badge once the new cards' metadata is indexed. */
function refreshBadgeWhenIndexed(plugin: IrisCardsPlugin): void {
  const ref = plugin.app.metadataCache.on("resolved", () => {
    plugin.app.metadataCache.offref(ref);
    plugin.updateBadge();
  });
}

// ─── Image Occlusion ────────────────────────────────────────────────

function findImageInSelection(plugin: IrisCardsPlugin, editor: Editor, ctxFile: TFile | null): TFile | null {
  // Prefer the selection; fall back to the cursor's line, since clicking an
  // image embed in Live Preview selects the widget without selecting any text.
  const sel = editor.getSelection().trim();
  const candidate = sel || editor.getLine(editor.getCursor().line).trim();
  const path = extractImagePath(candidate);
  if (!path) return null;
  return plugin.app.metadataCache.getFirstLinkpathDest(path, ctxFile?.path ?? "");
}

async function openOcclusionEditorForImage(
  plugin: IrisCardsPlugin,
  imageFile: TFile,
  source?: { file: TFile; module?: string; date?: string },
): Promise<void> {
  const onSave = async (regions: OcclusionRegion[]) => {
    const cardsFolder = plugin.settings.cardsFolder.trim() || "Iris Cards";
    const { question, answer } = encodeImageOcclusion(`![[${imageFile.path}]]`, regions);
    const variant = {
      exerciseType: "Image Occlusion" as const,
      question, answer,
      acceptedAnswers: [], knownIncorrect: [],
      lastReviewed: null, suspended: false, recordMs: null, difficulty: null,
    };
    const body = `![[${imageFile.path}]]`;
    const newFile = await plugin.cardStore.createCard(cardsFolder, body, source);
    await plugin.app.vault.process(newFile, (content) => content + buildQABlock([variant]));
    plugin.qaCache.delete(newFile.path);

    const ref = plugin.app.metadataCache.on("resolved", () => {
      plugin.app.metadataCache.offref(ref);
      plugin.updateBadge();
    });
    notifyCards(plugin, `Image occlusion card saved (${regions.length} regions).`, [{ file: newFile, text: imageFile.basename }]);
  };

  new ImageOcclusionEditor(plugin.app, plugin, imageFile, [], onSave).open();
}

export async function createImageOcclusionCard(plugin: IrisCardsPlugin): Promise<void> {
  // 1) Active file is an image → use it directly
  const activeFile = plugin.app.workspace.getActiveFile();
  if (activeFile && IMAGE_EXTS.has(activeFile.extension.toLowerCase())) {
    return openOcclusionEditorForImage(plugin, activeFile);
  }

  // 2) Markdown editor with an image embed selected → use that
  const mdView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
  if (mdView) {
    const found = findImageInSelection(plugin, mdView.editor, mdView.file);
    if (found) {
      const srcFm = mdView.file ? plugin.app.metadataCache.getFileCache(mdView.file)?.frontmatter : undefined;
      return openOcclusionEditorForImage(plugin, found, mdView.file ? {
        file: mdView.file,
        module: srcFm?.["module"] ?? undefined,
        date: srcFm?.["date"] ?? undefined,
      } : undefined);
    }
  }

  // 3) Fall back to file picker
  new ImageSuggestModal(plugin.app, (file) => {
    void openOcclusionEditorForImage(plugin, file);
  }).open();
}

// ─── Manual card (no AI) ────────────────────────────────────────────

/**
 * Write a hand-authored card straight to disk — no LLM, no pregeneration.
 * Eligible is locked to the authored type so pregen sees the card as fully
 * covered and never reaches for the API to add alternate exercise types.
 */
async function createManualCard(
  plugin: IrisCardsPlugin,
  authored: AuthoredCard,
): Promise<void> {
  const cardsFolder = plugin.settings.cardsFolder.trim() || "Iris Cards";

  // Attach to the active note (if any) so the card inherits parent-note,
  // module, and displayTitle — same wiring as makeFlashcard. Skip when the
  // active file is itself a card, so we don't make a card a child of a card.
  const activeFile = plugin.app.workspace.getActiveFile();
  const inCardsFolder = activeFile ? activeFile.path.startsWith(cardsFolder + "/") : false;
  const srcFm = activeFile && !inCardsFolder
    ? plugin.app.metadataCache.getFileCache(activeFile)?.frontmatter
    : undefined;
  const source = activeFile && !inCardsFolder ? {
    file: activeFile,
    module: srcFm?.["module"] ?? undefined,
    date: srcFm?.["date"] ?? undefined,
  } : undefined;

  const newFile = await plugin.cardStore.createCard(cardsFolder, authored.factText, source);
  await plugin.app.vault.process(newFile, (content) => content + buildQABlock([authored.variant], [authored.variant.exerciseType]));
  plugin.qaCache.delete(newFile.path);

  const ref = plugin.app.metadataCache.on("resolved", () => {
    plugin.app.metadataCache.offref(ref);
    plugin.updateBadge();
  });
  notifyCards(plugin, "Card saved.", [{ file: newFile, text: authored.factText }]);
}

class ManualCardModal extends Modal {
  constructor(private plugin: IrisCardsPlugin) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("iris-manual-card-modal");
    this.setTitle("Create card");
    this.buildForm();
  }

  /**
   * (Re)build a fresh form. After each save the modal stays open with cleared
   * fields so cards can be made back-to-back; Esc closes when done.
   */
  private buildForm(): void {
    const host = this.contentEl.createDiv();
    buildCardAuthorForm(host, {
      app: this.plugin.app,
      plugin: this.plugin,
      saveLabel: "Create card",
      initialTypeId: this.plugin.settings.authorLastType,
      onTypeChange: (id) => void this.plugin.updateSetting("authorLastType", id),
      onSave: async (authored) => {
        await createManualCard(this.plugin, authored);
        host.remove();
        this.buildForm();
      },
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export function createCardManually(plugin: IrisCardsPlugin): void {
  new ManualCardModal(plugin).open();
}
