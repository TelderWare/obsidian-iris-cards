import { Editor, Keymap, MarkdownView, MarkdownFileInfo, Modal, TFile, Notice } from "obsidian";
import { stripMarkdown } from "./utils";
import type IrisCardsPlugin from "../main";
import { ImageOcclusionEditor } from "../widgets/image-occlusion-editor";
import { ImageSuggestModal, IMAGE_EXTS } from "../widgets/image-suggest";
import { encodeImageOcclusion, extractImagePath, type OcclusionRegion } from "../types/image-occlusion";
import { buildQABlock, parseQABlock } from "../types/qa-block";
import { buildCardAuthorForm, CardEditModal, type AuthoredCard } from "../review/card-author";
import { getGroupOrders, getParentNoteName } from "../scheduler";
import { inferColumnRoles, parseMarkdownTable } from "./table-cards";
import { previewCapture, type CaptureSource, type PlannedCard } from "./capture-preview";
import type { QAVariant } from "../types/exercises";
import { aiEnabled } from "../ai";
import { writeCardsFor } from "../agent/run";
import { saveAgentCards, contextLineOf, AI_CARDS_KEY } from "../agent/save-cards";
import { recordFeedback } from "../agent/style";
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
  action?: { label: string; onClick: () => void },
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
  if (action) {
    const btn = notice.messageEl.createEl("button", { cls: "iris-notice-action", text: action.label });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      notice.hide();
      action.onClick();
    });
  }
}

/**
 * Reopen a just-saved card's variant in the authoring form, so a typo in a
 * quick capture is fixed in the form rather than in the card's encoded lines.
 */
function editSavedCard(plugin: IrisCardsPlugin, file: TFile, variant: QAVariant): void {
  new CardEditModal(plugin.app, plugin, variant, async (authored) => {
    await plugin.cardStore.updateVariants(file, (vs, eligible) => {
      const idx = vs.findIndex(v => v.question === variant.question && v.exerciseType === variant.exerciseType);
      const content = {
        exerciseType: authored.variant.exerciseType,
        question: authored.variant.question,
        answer: authored.variant.answer,
      };
      if (idx === -1) vs.push(authored.variant);
      else vs[idx] = { ...vs[idx], ...content };
      // Still hand-authored: Eligible follows the type, so pregeneration keeps
      // treating the card as fully covered.
      eligible.splice(0, eligible.length, authored.variant.exerciseType);
    });
    plugin.qaCache.delete(file.path);
  }).open();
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

// Detect multiple structured fact lines — each non-empty line must match the same separator.
// Checked in specificity order so "::" doesn't fall through to ":".
function parseBulkFacts(text: string): string[] | null {
  const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 2) return null;
  const patterns = [
    /^[^:]+::\s*.+$/,  // term :: definition
    /^[^\t]+\t.+$/,    // term<tab>definition
    /^[^:]+:\s*.+$/,   // term: definition
  ];
  if (patterns.some(p => lines.every(l => p.test(l)))) return lines;
  return null;
}

// Detect a hand-authored "Q: ... A: ..." selection. Tolerant of multi-line Q
// (e.g. MC option lists), leading whitespace, and `Q :` spacing.
function parseQAShortcut(text: string): { question: string; answer: string } | null {
  const m = text.match(/^\s*Q\s*:\s*([\s\S]*?)\n\s*A\s*:\s*([\s\S]+?)\s*$/);
  if (!m) return null;
  const question = m[1].trim();
  const answer = m[2].trim();
  if (!question || !answer) return null;
  return { question, answer };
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

  // Fast path: selection is already a Q:/A: pair — store it verbatim, no LLM.
  // Eligible: Q&A is set so pregeneration sees the single Q&A variant as full
  // coverage and won't re-classify or generate alternates.
  const shortcut = parseQAShortcut(selection);
  if (shortcut) {
    const newFile = await plugin.cardStore.createCard(cardsFolder, cardBody, source);
    const variant = {
      exerciseType: "Q&A" as const,
      question: shortcut.question,
      answer: shortcut.answer,
      acceptedAnswers: [],
      knownIncorrect: [],
      lastReviewed: null,
      suspended: false,
      recordMs: null,
      difficulty: null,
    };
    await plugin.app.vault.process(newFile, (content) => content + buildQABlock([variant], ["Q&A"]));
    plugin.qaCache.delete(newFile.path);

    const ref = plugin.app.metadataCache.on("resolved", () => {
      plugin.app.metadataCache.offref(ref);
      plugin.updateBadge();
    });
    notifyCards(plugin, "Card saved.", [{ file: newFile, text: shortcut.question }],
      { label: "Edit", onClick: () => editSavedCard(plugin, newFile, variant) });
    return;
  }

  // A Markdown table, or several "term: definition" lines, would make many
  // cards from one guess about the selection's shape — so they're shown first.
  // The preview lists every card (each can be dropped), lets a table's column
  // roles be changed, takes the group name, and can fall back to keeping the
  // selection as one card. A table is checked first: its `|:---|` separator
  // row would pass for a "term: definition" line.
  const table = parseMarkdownTable(rawSelection);
  const lines = table ? null : parseBulkFacts(selection);
  if (table || lines) {
    const kind: CaptureSource["kind"] = table ? "table" : "list";
    const result = await previewCapture(plugin.app, {
      source: table ? { kind: "table", table, roles: inferColumnRoles(table) } : { kind: "list", facts: lines! },
      lookup: (text) => {
        const key = factKey(text);
        return { key, existing: captured.get(key) };
      },
      existingGroups: [...getGroupOrders(plugin.app, cardsFolder).keys()].sort(),
    });
    if (!result) return;
    if (result.mode === "cards") {
      await saveCards(plugin, kind, result.cards, result.group, contextLine, cardsFolder, source);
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
 * Write the cards the capture preview kept.
 *
 * In a group, list facts start one at a time so confusable ones aren't learned
 * together: a new group's first fact is reviewable now and the rest wait;
 * joining an existing group queues them all behind its current members. A
 * table's cards never wait — a table makes several cards per row, and starting
 * them one at a time would leave just the first reviewable.
 *
 * Cards with a finished variant (table cards) have Eligible locked to their
 * own type, so pregeneration sees them as fully covered and never spends the
 * API on them. Plain facts get their variants generated once reviewable.
 */
async function saveCards(
  plugin: IrisCardsPlugin,
  kind: CaptureSource["kind"],
  cards: PlannedCard[],
  groupName: string | null,
  contextLine: string,
  cardsFolder: string,
  source: { file: TFile; module?: string; date?: string } | undefined,
): Promise<void> {
  const apiKey = plugin.settings.anthropicApiKey;
  const canGenerate = aiEnabled(plugin);
  let order = groupName ? (getGroupOrders(plugin.app, cardsFolder).get(groupName) ?? 0) : 0;
  let waiting = 0;
  const saved: { file: TFile; text: string }[] = [];
  for (const card of cards) {
    order++;
    const body = contextLine ? `${contextLine}

${card.factText}` : card.factText;
    const group = groupName ? { name: groupName, order, waiting: kind === "list" && order > 1 } : undefined;
    if (group?.waiting) waiting++;
    const file = await plugin.cardStore.createCard(cardsFolder, body, source, group);
    if (card.variant) {
      await plugin.app.vault.process(file, (content) => content + buildQABlock([card.variant!], card.eligible ?? [card.variant!.exerciseType]));
      plugin.qaCache.delete(file.path);
    } else if (!group?.waiting && canGenerate) {
      // Waiting facts get their variants when they're started (pregenerateAll
      // covers newly due cards) — no API spend up front.
      plugin.pregen.pregenerateQA(file, apiKey);
    }
    saved.push({ file, text: card.factText });
  }

  refreshBadgeWhenIndexed(plugin);
  const count = `${cards.length} card${cards.length === 1 ? "" : "s"}`;
  const message = !groupName
    ? `${count} saved.`
    : waiting > 0
      ? `${count} saved to "${groupName}". ${waiting} wait${waiting === 1 ? "s" : ""} to be started one at a time.`
      : `${count} saved to "${groupName}".`;
  notifyCards(plugin, message, saved);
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
