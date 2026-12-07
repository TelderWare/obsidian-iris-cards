import { App, Modal, TFile } from "obsidian";
import type { ExerciseType, QAVariant } from "../types/exercises";
import { exerciseTypeLabel } from "../types/exercises";
import { buildTableCards, type ColumnRole, type ParsedTable } from "./table-cards";
import type { AgentCard, AgentResult } from "../agent/card-agent";

/**
 * The preview a capture shows before it writes cards. It says what the
 * selection was read as and lists every card it would make; each can be left
 * out. Three sources:
 *
 *   - list / table: cards made locally from a selection's shape. Cards already
 *     made from this note show greyed; a table's column roles can be changed,
 *     with the list following along; a group name can be given; and "Save as
 *     one card" undoes the guess and keeps the selection as a single fact.
 *   - agent: the card writer's cards for one fact, each with the line saying
 *     what it tests. "Try again with a note…" reruns the writer with the note;
 *     "Save fact only" keeps the fact with no cards, to write by hand later.
 *
 * Nothing is written here: the modal resolves to what to save, or to null when
 * closed without saving.
 */

/** A card the capture would write. Facts without a variant are written later
 * (the card writer, or the authoring step in review). */
export interface PlannedCard {
  factText: string;
  variant?: QAVariant;
  eligible?: ExerciseType[];
}

export type CaptureSource =
  | { kind: "list"; facts: string[] }
  | { kind: "table"; table: ParsedTable; roles: ColumnRole[] }
  | {
      kind: "agent";
      fact: string;
      result: AgentResult;
      retry: (note: string, previous: string[]) => Promise<AgentResult>;
    };

export type PreviewResult =
  | { mode: "cards"; cards: PlannedCard[]; group: string | null }
  | { mode: "single" }
  /** `rejected`: cards the learner left out or retried away; `notes`: their retry notes. */
  | { mode: "agent"; kept: AgentCard[]; rejected: AgentCard[]; notes: string[] }
  | { mode: "fact-only"; rejected: AgentCard[]; notes: string[] };

export interface PreviewOpts {
  source: CaptureSource;
  /** Same-fact key, and the card already made from it in this note, if any. */
  lookup: (factText: string) => { key: string; existing?: TFile };
  existingGroups: string[];
}

const ROLE_LABELS: Record<ColumnRole, string> = {
  identifying: "Names the row",
  describing: "Asked about",
  ignore: "Leave out",
};

interface Row {
  key: string;
  label: string;
  /** Second line, muted: the card's type and what it tests. */
  sub?: string;
  existing?: TFile;
  planned?: PlannedCard;
  agent?: AgentCard;
}

class CapturePreviewModal extends Modal {
  private done = false;
  private roles: ColumnRole[];
  /** Cards switched off, by key — kept across role changes so a choice sticks. */
  private unchecked = new Set<string>();
  private groupName = "";
  private rows: Row[] = [];
  private agentResult: AgentResult | null = null;
  /** Agent cards replaced by a retry: the learner turned them down. */
  private retriedAway: AgentCard[] = [];
  private retryNotes: string[] = [];
  private busy = false;

  private listEl!: HTMLElement;
  private countEl!: HTMLElement;
  private toggleAllBtn!: HTMLButtonElement;
  private saveBtn!: HTMLButtonElement;
  private groupDescEl?: HTMLElement;

  constructor(app: App, private opts: PreviewOpts, private onDone: (r: PreviewResult | null) => void) {
    super(app);
    const src = opts.source;
    this.roles = src.kind === "table" ? [...src.roles] : [];
    if (src.kind === "agent") this.agentResult = src.result;
  }

  onOpen(): void {
    const { contentEl, opts } = this;
    contentEl.empty();
    this.modalEl.addClass("iris-capture-modal");
    const src = opts.source;

    if (src.kind === "table") {
      const r = src.table.rows.length;
      this.setTitle("Cards from a table");
      contentEl.createEl("p", {
        cls: "iris-capture-desc",
        text: `${r} row${r === 1 ? "" : "s"}, ${src.table.headers.length} columns. Each row gets one Multi-sided card from the columns that name it, and a question for each column that's asked about.`,
      });
      this.buildRoles(contentEl, src.table);
    } else if (src.kind === "list") {
      const n = src.facts.length;
      this.setTitle("Cards from a list");
      contentEl.createEl("p", { cls: "iris-capture-desc", text: `${n} line${n === 1 ? "" : "s"}, read as one fact each.` });
    } else {
      this.setTitle("New cards");
      const fact = src.fact.split("\n").filter(l => l.trim() && !/^\s*\(Context:/i.test(l)).join(" ");
      contentEl.createEl("p", { cls: "iris-capture-desc iris-capture-fact", text: fact });
    }

    const listHead = contentEl.createDiv({ cls: "iris-capture-list-head" });
    this.countEl = listHead.createSpan({ cls: "iris-capture-count" });
    this.toggleAllBtn = listHead.createEl("button", { cls: "iris-capture-link" });
    this.toggleAllBtn.addEventListener("click", () => {
      const fresh = this.rows.filter(r => !r.existing);
      const allOn = fresh.every(r => !this.unchecked.has(r.key));
      for (const r of fresh) {
        if (allOn) this.unchecked.add(r.key);
        else this.unchecked.delete(r.key);
      }
      this.renderList();
    });
    this.listEl = contentEl.createDiv({ cls: "iris-capture-list" });

    if (src.kind === "agent") this.buildRetry(contentEl, src);
    else this.buildGroup(contentEl);

    const footer = contentEl.createDiv({ cls: "iris-capture-footer" });
    const alt = footer.createEl("button", {
      cls: "iris-capture-link",
      text: src.kind === "agent" ? "Save fact only, write cards later" : "Save as one card instead",
    });
    alt.addEventListener("click", () => {
      if (this.busy) return;
      this.finish(src.kind === "agent"
        ? { mode: "fact-only", rejected: [...this.retriedAway, ...this.currentAgentCards()], notes: this.retryNotes }
        : { mode: "single" });
    });
    const right = footer.createDiv({ cls: "iris-capture-buttons" });
    right.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.finish(null));
    this.saveBtn = right.createEl("button", { cls: "mod-cta" });
    this.saveBtn.addEventListener("click", () => this.save());

    contentEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const t = e.target;
      // Enter in the retry box retries; in the group box, or with Ctrl/Cmd, saves.
      if (t instanceof HTMLInputElement && t.hasClass("iris-capture-retry-input")) return;
      if (e.metaKey || e.ctrlKey || (t instanceof HTMLInputElement && t.type === "text")) {
        e.preventDefault();
        this.save();
      }
    });

    this.rebuildRows();
    window.setTimeout(() => this.saveBtn.focus(), 0);
  }

  private buildRoles(parent: HTMLElement, table: ParsedTable): void {
    const grid = parent.createDiv({ cls: "iris-capture-roles" });
    table.headers.forEach((header, c) => {
      const row = grid.createDiv({ cls: "iris-capture-role" });
      const label = row.createDiv({ cls: "iris-capture-role-name" });
      label.createSpan({ text: header || `Column ${c + 1}` });
      const samples = table.rows.map(r => r[c]).filter(Boolean).slice(0, 3);
      if (samples.length > 0) {
        label.createSpan({ cls: "iris-capture-role-sample", text: samples.join(", ") + (table.rows.length > 3 ? ", …" : "") });
      }
      const select = row.createEl("select", { cls: "dropdown" });
      select.setAttr("aria-label", `Role of ${header || `column ${c + 1}`}`);
      for (const role of Object.keys(ROLE_LABELS) as ColumnRole[]) {
        select.createEl("option", { text: ROLE_LABELS[role], attr: { value: role } });
      }
      select.value = this.roles[c];
      select.addEventListener("change", () => {
        this.roles[c] = select.value as ColumnRole;
        this.rebuildRows();
      });
    });
  }

  private buildGroup(parent: HTMLElement): void {
    const wrap = parent.createDiv({ cls: "iris-capture-group" });
    const id = `iris-capture-groups-${Date.now()}`;
    const input = wrap.createEl("input", {
      type: "text",
      cls: "iris-capture-group-input",
      attr: { placeholder: "Group name (optional)", list: id },
    });
    const options = wrap.createEl("datalist", { attr: { id } });
    for (const name of this.opts.existingGroups) options.createEl("option", { attr: { value: name } });
    this.groupDescEl = wrap.createDiv({ cls: "iris-capture-group-desc" });
    input.addEventListener("input", () => {
      this.groupName = input.value.trim();
      this.renderGroupDesc();
    });
    this.renderGroupDesc();
  }

  private buildRetry(parent: HTMLElement, src: Extract<CaptureSource, { kind: "agent" }>): void {
    const wrap = parent.createDiv({ cls: "iris-capture-retry" });
    const input = wrap.createEl("input", {
      type: "text",
      cls: "iris-capture-retry-input",
      attr: { placeholder: "Try again with a note… (harder, ask it the other way round, no True/False)" },
    });
    const btn = wrap.createEl("button", { text: "Try again" });
    const run = async () => {
      const note = input.value.trim();
      if (!note || this.busy) return;
      this.busy = true;
      btn.disabled = true;
      input.disabled = true;
      this.saveBtn.disabled = true;
      this.listEl.empty();
      this.listEl.createDiv({ cls: "iris-capture-empty", text: "Writing new cards…" });
      const previous = this.currentAgentCards();
      try {
        const result = await src.retry(note, previous.map(c => c.label));
        this.retriedAway.push(...previous);
        this.retryNotes.push(note);
        this.agentResult = result;
        this.unchecked.clear();
        input.value = "";
      } catch (err) {
        console.error("[Iris] card writer retry failed", err);
        this.listEl.empty();
        this.listEl.createDiv({ cls: "iris-capture-empty", text: `Couldn't write new cards: ${(err as Error).message}` });
      } finally {
        this.busy = false;
        btn.disabled = false;
        input.disabled = false;
      }
      this.rebuildRows();
    };
    btn.addEventListener("click", () => void run());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); void run(); }
    });
  }

  private renderGroupDesc(): void {
    if (!this.groupDescEl) return;
    const joining = this.groupName && this.opts.existingGroups.includes(this.groupName);
    let text: string;
    if (this.opts.source.kind === "list") {
      text = !this.groupName
        ? "Grouped facts start one at a time, so similar ones aren't learned together. Leave empty to start them all now."
        : joining
          ? `Joins "${this.groupName}": these wait behind its current facts, and you start each when you're ready.`
          : "The first fact starts now; you start each of the rest when you're ready.";
    } else {
      text = !this.groupName
        ? "A group keeps these together under one name in the card library. All of them start straight away."
        : joining
          ? `Joins "${this.groupName}". All of these start straight away.`
          : "All of these start straight away.";
    }
    this.groupDescEl.setText(text);
  }

  private currentAgentCards(): AgentCard[] {
    return this.agentResult?.kind === "cards" ? this.agentResult.cards : [];
  }

  /** Recompute the cards (a role changed, or a retry came back) and redraw. */
  private rebuildRows(): void {
    const src = this.opts.source;
    this.rows = [];
    if (src.kind === "agent") {
      for (const card of this.currentAgentCards()) {
        this.rows.push({
          key: card.id + ":" + card.label,
          label: card.label,
          sub: `${exerciseTypeLabel(card.variant.exerciseType)} · ${card.tests}`,
          agent: card,
        });
      }
      this.renderList();
      return;
    }
    const planned: PlannedCard[] = src.kind === "table"
      ? buildTableCards(src.table, this.roles)
      : src.facts.map(f => ({ factText: f }));
    const seen = new Set<string>();
    for (const card of planned) {
      const { key, existing } = this.opts.lookup(card.factText);
      if (seen.has(key)) continue; // the same fact twice in one selection
      seen.add(key);
      this.rows.push({ key, label: cardLabel(card), existing, planned: card });
    }
    this.renderList();
  }

  private renderList(): void {
    this.listEl.empty();
    if (this.rows.length === 0) {
      const src = this.opts.source;
      this.listEl.createDiv({
        cls: "iris-capture-empty",
        text: src.kind !== "agent"
          ? "Nothing to make yet. A row needs two columns that name it, or one that names it and one that's asked about."
          : this.agentResult?.kind === "declined"
            ? `No cards: ${this.agentResult.reason || "the writer found nothing worth testing."}`
            : "No cards were written. Try again with a note, or save the fact and write them yourself.",
      });
    }
    for (const row of this.rows) {
      const item = this.listEl.createEl("label", { cls: "iris-capture-item" });
      const box = item.createEl("input", { type: "checkbox" });
      const text = item.createDiv({ cls: "iris-capture-item-text" });
      text.createDiv({ text: row.label });
      if (row.sub) text.createDiv({ cls: "iris-capture-item-sub", text: row.sub });
      if (row.existing) {
        item.addClass("is-existing");
        box.checked = false;
        box.disabled = true;
        item.createSpan({ cls: "iris-capture-item-note", text: "Already a card" });
        continue;
      }
      box.checked = !this.unchecked.has(row.key);
      box.addEventListener("change", () => {
        if (box.checked) this.unchecked.delete(row.key);
        else this.unchecked.add(row.key);
        this.renderCount();
      });
    }
    this.renderCount();
  }

  private selected(): Row[] {
    return this.rows.filter(r => !r.existing && !this.unchecked.has(r.key));
  }

  private renderCount(): void {
    const n = this.selected().length;
    const existing = this.rows.filter(r => r.existing).length;
    const fresh = this.rows.length - existing;
    this.countEl.setText(fresh === 0 ? "" : `${n} of ${fresh} selected`
      + (existing > 0 ? ` · ${existing} already ${existing === 1 ? "a card" : "cards"}` : ""));
    this.saveBtn.setText(n === 0 ? "Save" : `Save ${n} card${n === 1 ? "" : "s"}`);
    this.saveBtn.disabled = n === 0 || this.busy;
    this.toggleAllBtn.setText(n === fresh ? "Select none" : "Select all");
    this.toggleAllBtn.toggleClass("iris-hidden", fresh === 0);
  }

  private save(): void {
    if (this.busy) return;
    const chosen = this.selected();
    if (chosen.length === 0) return;
    if (this.opts.source.kind === "agent") {
      const kept = chosen.map(r => r.agent!);
      const rejected = [...this.retriedAway, ...this.rows.filter(r => r.agent && !kept.includes(r.agent)).map(r => r.agent!)];
      this.finish({ mode: "agent", kept, rejected, notes: this.retryNotes });
      return;
    }
    this.finish({ mode: "cards", cards: chosen.map(r => r.planned!), group: this.groupName || null });
  }

  private finish(result: PreviewResult | null): void {
    if (this.done) return;
    this.done = true;
    this.onDone(result);
    this.close();
  }

  onClose(): void {
    // Esc or clicking away saves nothing: the preview is the decision point.
    if (!this.done) {
      this.done = true;
      this.onDone(null);
    }
    this.contentEl.empty();
  }
}

/** One line for the list: a table question reads as question → answer, a
 * Multi-sided card or a fact as its lines joined. */
function cardLabel(card: PlannedCard): string {
  if (card.variant?.exerciseType === "Q&A") return `${card.variant.question} → ${card.variant.answer}`;
  return card.factText.split("\n").map(l => l.trim()).filter(Boolean).join(" · ");
}

export function previewCapture(app: App, opts: PreviewOpts): Promise<PreviewResult | null> {
  return new Promise((resolve) => new CapturePreviewModal(app, opts, resolve).open());
}
