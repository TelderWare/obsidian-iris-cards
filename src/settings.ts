import { App, DropdownComponent, Notice, PluginSettingTab, Setting } from "obsidian";
import type IrisCardsPlugin from "./main";
import { setFSRSWeights } from "./scheduler";
import { describeVoice, elevenLabsTTS, fetchVoices, type ElevenLabsVoice } from "./api/elevenlabs";

export type BadgePosition = "top-right" | "top-left" | "bottom-right" | "bottom-left" | "off";
export type ElevenLabsModel = "eleven_flash_v2_5" | "eleven_turbo_v2_5" | "eleven_multilingual_v2" | "eleven_v3";

export interface IrisCardsSettings {
  // Cards
  cardsFolder: string;
  // Master switch for every AI-backed feature (the card writer and AI
  // marking). Off by default — the plugin works fully AI-independent.
  aiFeatures: boolean;
  // Experimental features (currently: audio-only review mode).
  experimentalMode: boolean;
  anthropicApiKey: string;
  claudeModel: string;
  // The card-writing agent's model, and the vault note holding the learner's
  // card-style preferences it reads on every run.
  cardAgentModel: string;
  cardStylePath: string;
  // Who marks typed answers: Claude alone, or Jev (TypeSafe's fast decision
  // model) first, with Claude settling the answers Jev is unsure of.
  marker: "claude" | "jev";
  typesafeApiKey: string;
  autoMark: boolean;
  // Accept a typed answer the moment it matches, without waiting for Enter.
  acceptOnMatch: boolean;
  soundFeedback: boolean;
  flashFeedback: boolean;
  badgePosition: BadgePosition;
  desiredRetention: number;
  // Cap on never-reviewed cards introduced per day (Anki's "new cards/day").
  // Reviews of already-started cards are never limited.
  newCardsPerDay: number;
  // Audio review
  elevenLabsApiKey: string;
  elevenLabsVoiceId: string;
  // One model for every TTS path (streaming, prefetch, relay, preview) so the
  // chosen voice always sounds the same.
  elevenLabsModel: ElevenLabsModel;
  audioAutoAdvanceMs: number;
  // FSRS optimizer — null means use the built-in defaults.
  fsrsWeights: number[] | null;
  fsrsFitLoss: number | null;
  fsrsFitBaselineLoss: number | null;
  fsrsFitDate: string | null;
  fsrsFitSamples: number | null;
  // Re-fit weights automatically on load once enough new reviews accumulate.
  fsrsAutoOptimize: boolean;
  // Review view — persisted module filter (module codes).
  reviewModuleFilter: string[];
  // Review view — persisted exercise-type filter (empty = all types).
  reviewTypeFilter: string[];
  // Review view — vault paths of notes whose cards are kept out of review.
  reviewBlockedNotes: string[];
  // Internal
  // Last-used type chip in the card-authoring form, restored on next open.
  authorLastType: string;
  hotkeysConfiguredV4: boolean;
  displayTitleBackfillV1: boolean;
  // Card keys already added to Elegance's hidden list (each is added once).
  eleganceHiddenKeys: string[];
}

export const DEFAULT_SETTINGS: IrisCardsSettings = {
  cardsFolder: "Iris Cards",
  aiFeatures: false,
  experimentalMode: false,
  anthropicApiKey: "",
  claudeModel: "claude-sonnet-5-5",
  cardAgentModel: "claude-opus-5-5",
  cardStylePath: "Card style.md",
  marker: "claude",
  typesafeApiKey: "",
  autoMark: false,
  acceptOnMatch: false,
  soundFeedback: true,
  flashFeedback: true,
  badgePosition: "bottom-left",
  desiredRetention: 0.9,
  newCardsPerDay: 20,
  elevenLabsApiKey: "",
  elevenLabsVoiceId: "",
  elevenLabsModel: "eleven_flash_v2_5",
  audioAutoAdvanceMs: 2000,
  fsrsWeights: null,
  fsrsFitLoss: null,
  fsrsFitBaselineLoss: null,
  fsrsFitDate: null,
  fsrsFitSamples: null,
  fsrsAutoOptimize: true,
  reviewModuleFilter: [],
  reviewTypeFilter: [],
  reviewBlockedNotes: [],
  authorLastType: "qa",
  hotkeysConfiguredV4: false,
  displayTitleBackfillV1: false,
  eleganceHiddenKeys: [],
};

/** Models the Marking model dropdown offers; a saved choice outside these
 * (an older model) falls back to the default. */
export const MARKING_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

/** A setting description ending in links, joined "A, or B." — e.g. where to
 * get an API key and where to watch what it spends. */
function linkedDesc(text: string, links: [label: string, url: string][]): DocumentFragment {
  const frag = document.createDocumentFragment();
  frag.append(text);
  links.forEach(([label, url], i) => {
    if (i > 0) frag.append(i === links.length - 1 ? ", or " : ", ");
    const a = document.createElement("a");
    a.href = url;
    a.textContent = label;
    frag.append(a);
  });
  frag.append(".");
  return frag;
}

export const FSRS_MIN_SAMPLES = 500;

// Auto re-fit only after this many *new* post-first reviews have accumulated
// since the last fit (or since zero, if never fit). Keeps the on-load refit
// from running on trivial deltas — and because each fit updates fsrsFitSamples
// to the current count, it won't re-trigger until another batch accrues.
export const FSRS_AUTO_REFIT_NEW_SAMPLES = 200;

const VOICE_PREVIEW_TEXT = "Here's how your review questions will sound.";

export class IrisCardsSettingTab extends PluginSettingTab {
  plugin: IrisCardsPlugin;
  // Kept across re-renders so toggling a setting doesn't refetch the voice list.
  private cachedVoices: ElevenLabsVoice[] | null = null;
  private previewAudio: HTMLAudioElement | null = null;
  private previewUrl: string | null = null;

  constructor(app: App, plugin: IrisCardsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();

    type BoolKey = { [K in keyof IrisCardsSettings]: IrisCardsSettings[K] extends boolean ? K : never }[keyof IrisCardsSettings];
    type StrKey = { [K in keyof IrisCardsSettings]: IrisCardsSettings[K] extends string ? K : never }[keyof IrisCardsSettings];

    const addToggle = (name: string, desc: string, key: BoolKey, onChange?: () => void) =>
      new Setting(containerEl).setName(name).setDesc(desc).addToggle(t =>
        t.setValue(s[key]).onChange(async (v) => { (s as unknown as Record<string, unknown>)[key] = v; await save(); onChange?.(); }));

    const addText = (name: string, desc: string, key: StrKey, placeholder: string) =>
      new Setting(containerEl).setName(name).setDesc(desc).addText(t =>
        t.setPlaceholder(placeholder).setValue(s[key]).onChange(async (v) => { (s as unknown as Record<string, unknown>)[key] = v.trim(); await save(); }));

    // ─── Cards ──────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Cards" });
    addText("Cards folder", "Folder where Iris Cards are stored.", "cardsFolder", "Iris Cards");
    addToggle("Accept answers as you type", "Accept a typed answer the moment it's right, without pressing Enter. Off by default, because it lets you find the answer by trial and error.", "acceptOnMatch");
    addToggle("Sound feedback", "Play a chime for correct, a buzz for incorrect and a fanfare when you finish.", "soundFeedback");
    addToggle("Flash feedback", "Flash the screen green or red on correct/incorrect, with confetti when you finish.", "flashFeedback");

    new Setting(containerEl).setName("Badge position").setDesc("Where to show the due-card count badge on the ribbon icon.").addDropdown(d =>
      d.addOptions({
        "top-right": "Top right",
        "top-left": "Top left",
        "bottom-right": "Bottom right",
        "bottom-left": "Bottom left",
        off: "Disabled",
      }).setValue(s.badgePosition).onChange(async (v) => { s.badgePosition = v as BadgePosition; await save(); this.plugin.updateBadge(); }));

    // ─── Scheduling ─────────────────────────────────────────
    containerEl.createEl("h3", { text: "Scheduling" });

    new Setting(containerEl).setName("Desired retention").setDesc("Target probability of remembering a card when it comes due (0.70–0.97). Higher = more frequent reviews.").addSlider(sl =>
      sl.setLimits(0.70, 0.97, 0.01).setValue(s.desiredRetention).setDynamicTooltip().onChange(async (v) => { s.desiredRetention = v; await save(); this.plugin.updateBadge(); }));

    new Setting(containerEl).setName("New cards per day").setDesc("Most never-reviewed cards to introduce each day. Reviews of cards you've started aren't limited, and practice mode ignores this. 0 pauses new cards.").addText(t => {
      t.inputEl.type = "number";
      t.inputEl.min = "0";
      t.setPlaceholder("20").setValue(String(s.newCardsPerDay)).onChange(async (v) => {
        const n = Math.floor(Number(v));
        if (v.trim() === "" || !isFinite(n) || n < 0) return;
        s.newCardsPerDay = n;
        await save();
        this.plugin.updateBadge();
      });
    });

    this.renderFSRSStatus(containerEl);

    // ─── AI features ────────────────────────────────────────
    containerEl.createEl("h3", { text: "AI features" });

    addToggle("Enable AI features", "Generate exercise variants and mark typed answers with Claude. Off by default — everything works without it; you write your own cards.", "aiFeatures", () => this.display());

    if (s.aiFeatures) {
      new Setting(containerEl).setName("Anthropic API key").setDesc(linkedDesc("For the card writer and marking. ", [["Get a key", "https://platform.claude.com/settings/keys"], ["see what you've used", "https://platform.claude.com/usage"]])).addText(t => {
        t.inputEl.type = "password";
        t.setPlaceholder("sk-ant-...").setValue(s.anthropicApiKey).onChange(async (v) => { s.anthropicApiKey = v.trim(); await save(); });
      });

      new Setting(containerEl).setName("Card writer model").setDesc("Model the card writer uses to turn captured facts into cards.").addDropdown(d =>
        d.addOption("claude-opus-5-5", "Claude Opus 5.5")
          .addOption("claude-sonnet-5-5", "Claude Sonnet 5.5")
          .addOption("claude-haiku-5-5", "Claude Haiku 5.5")
          .setValue(s.cardAgentModel).onChange(async (v) => { s.cardAgentModel = v; await save(); }));

      addText("Card style note", "Vault note with your card preferences. The card writer reads it on every run and updates it from your edits and retry notes; edit it freely.", "cardStylePath", "Card style.md");

      new Setting(containerEl).setName("Marking model").setDesc("Model used to mark typed answers, settle appeals and suggest image occlusions.").addDropdown(d =>
        d.addOption("claude-opus-5-5", "Claude Opus 5.5")
          .addOption("claude-sonnet-5-5", "Claude Sonnet 5.5")
          .addOption("claude-haiku-5-5", "Claude Haiku 5.5")
          .setValue(s.claudeModel).onChange(async (v) => { s.claudeModel = v; await save(); }));

      addToggle("Auto-mark", "Let AI mark your typed answer instead of self-marking.", "autoMark");

      new Setting(containerEl).setName("Marker").setDesc("Jev is TypeSafe's fast decision model: it marks in a fraction of a second, and answers it's unsure of go on to Claude when Claude is set up. Appeals always go to Claude.").addDropdown(d =>
        d.addOption("claude", "Claude")
          .addOption("jev", "Jev, then Claude when unsure")
          .setValue(s.marker).onChange(async (v) => { s.marker = v as "claude" | "jev"; await save(); this.display(); }));

      if (s.marker === "jev") {
        new Setting(containerEl).setName("TypeSafe API key").setDesc(linkedDesc("For Jev. ", [["Get a key", "https://console.typesafe.ai/keys"]])).addText(t => {
          t.inputEl.type = "password";
          t.setPlaceholder("TypeSafe key").setValue(s.typesafeApiKey).onChange(async (v) => { s.typesafeApiKey = v.trim(); await save(); });
        });
      }
    }

    // ─── Experimental ───────────────────────────────────────
    containerEl.createEl("h3", { text: "Experimental" });

    addToggle("Experimental features", "Enable experimental features: audio-only review mode (text-to-speech questions, spoken answers).", "experimentalMode", () => this.display());

    if (s.experimentalMode) {
      new Setting(containerEl).setName("ElevenLabs API key").setDesc(linkedDesc("For text-to-speech and speech-to-text. ", [["Get a key", "https://elevenlabs.io/app/settings/api-keys"]])).addText(t => {
        t.inputEl.type = "password";
        t.setPlaceholder("xi-...").setValue(s.elevenLabsApiKey).onChange(async (v) => { s.elevenLabsApiKey = v.trim(); await save(); });
      });

      this.renderVoiceSetting(containerEl);

      new Setting(containerEl).setName("Voice model").setDesc("ElevenLabs model used to read questions. Flash starts speaking fastest; v3 sounds most natural but is slower.").addDropdown(d =>
        d.addOption("eleven_flash_v2_5", "Flash v2.5 (fastest)")
          .addOption("eleven_turbo_v2_5", "Turbo v2.5")
          .addOption("eleven_multilingual_v2", "Multilingual v2")
          .addOption("eleven_v3", "v3 (most expressive, slowest)")
          .setValue(s.elevenLabsModel).onChange(async (v) => { s.elevenLabsModel = v as ElevenLabsModel; await save(); }));

      new Setting(containerEl).setName("Auto-advance delay").setDesc("Milliseconds to wait after feedback before showing the next card.").addSlider(sl =>
        sl.setLimits(1000, 5000, 500).setValue(s.audioAutoAdvanceMs).setDynamicTooltip().onChange(async (v) => { s.audioAutoAdvanceMs = v; await save(); }));
    }
  }

  hide(): void {
    this.stopPreview();
  }

  private renderVoiceSetting(containerEl: HTMLElement): void {
    const s = this.plugin.settings;
    const relay = (this.plugin.app as any).irisRelay;
    const useRelay = !!relay?.isElevenLabsConfigured?.();
    const canLoad = useRelay || !!s.elevenLabsApiKey;

    const voiceSetting = new Setting(containerEl).setName("Voice");
    let dropdown: DropdownComponent | null = null;

    // The description always states which voice audio review will use.
    const updateDesc = (status?: string) => {
      const id = s.elevenLabsVoiceId;
      const voice = this.cachedVoices?.find(v => v.voice_id === id);
      voiceSetting.descEl.empty();
      voiceSetting.descEl.appendText("ElevenLabs voice for reading questions.");
      voiceSetting.descEl.createEl("br");
      if (status) {
        voiceSetting.descEl.appendText(status);
      } else if (!id) {
        voiceSetting.descEl.appendText("No voice selected — audio review won't run until you pick one.");
      } else if (voice) {
        const summary = describeVoice(voice);
        voiceSetting.descEl.appendText(`Using ${voice.name}${summary ? ` (${summary})` : ""}.`);
        if (voice.description) {
          voiceSetting.descEl.createEl("br");
          voiceSetting.descEl.appendText(voice.description);
        }
      } else if (this.cachedVoices) {
        voiceSetting.descEl.appendText(`Voice ${id} isn't in your ElevenLabs library — pick another.`);
      } else {
        voiceSetting.descEl.appendText(`Using voice ID ${id}.`);
      }
    };

    const fillOptions = () => {
      if (!dropdown) return;
      const d = dropdown;
      const current = s.elevenLabsVoiceId;
      d.selectEl.empty();
      d.addOption("", "— select —");
      if (this.cachedVoices) {
        for (const v of this.cachedVoices) {
          const summary = describeVoice(v);
          d.addOption(v.voice_id, summary ? `${v.name} — ${summary}` : v.name);
        }
      }
      if (current && !this.cachedVoices?.some(v => v.voice_id === current)) {
        d.addOption(current, this.cachedVoices ? `Unavailable (${current})` : `Voice ID ${current}`);
      }
      d.setValue(current);
    };

    const loadVoices = async () => {
      if (this.cachedVoices || !canLoad) return;
      updateDesc("Loading voices…");
      try {
        this.cachedVoices = useRelay
          ? await relay.elevenLabsVoices({ callerId: "iris-cards:settings" })
          : await fetchVoices(s.elevenLabsApiKey);
        fillOptions();
        updateDesc();
      } catch {
        updateDesc("Couldn't load ElevenLabs voices. Check your API key.");
      }
    };

    voiceSetting.addDropdown(d => {
      dropdown = d;
      d.onChange(async (v) => {
        s.elevenLabsVoiceId = v;
        await this.plugin.saveSettings();
        this.stopPreview();
        updateDesc();
      });
    });
    voiceSetting.addExtraButton(b => b
      .setIcon("play")
      .setTooltip("Preview voice")
      .onClick(() => void this.previewVoice(useRelay ? relay : null)));

    fillOptions();
    updateDesc(canLoad ? undefined : "Add an ElevenLabs API key to see available voices.");
    void loadVoices();
  }

  /** Speak a sample with the selected voice and model, the same way audio review does. */
  private async previewVoice(relay: any): Promise<void> {
    const s = this.plugin.settings;
    this.stopPreview();
    if (!s.elevenLabsVoiceId) {
      new Notice("Pick a voice first.");
      return;
    }
    if (!relay && !s.elevenLabsApiKey) {
      new Notice("Add an ElevenLabs API key first.");
      return;
    }
    try {
      const encoded: ArrayBuffer = relay
        ? await relay.elevenLabsTTS(VOICE_PREVIEW_TEXT, s.elevenLabsVoiceId, { callerId: "iris-cards:settings", modelId: s.elevenLabsModel })
        : await elevenLabsTTS(VOICE_PREVIEW_TEXT, s.elevenLabsApiKey, s.elevenLabsVoiceId, s.elevenLabsModel);
      this.stopPreview();
      this.previewUrl = URL.createObjectURL(new Blob([encoded], { type: "audio/mpeg" }));
      this.previewAudio = new Audio(this.previewUrl);
      this.previewAudio.onended = () => this.stopPreview();
      await this.previewAudio.play();
    } catch (e) {
      new Notice(`Voice preview failed: ${e instanceof Error ? e.message : String(e)}`);
      this.stopPreview();
    }
  }

  private stopPreview(): void {
    this.previewAudio?.pause();
    this.previewAudio = null;
    if (this.previewUrl) {
      URL.revokeObjectURL(this.previewUrl);
      this.previewUrl = null;
    }
  }

  private renderFSRSStatus(containerEl: HTMLElement): void {
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();

    const statusEl = containerEl.createDiv({ cls: "iris-fsrs-status" });
    const renderStatus = () => {
      statusEl.empty();
      const lines: string[] = [];
      if (s.fsrsWeights) {
        const date = s.fsrsFitDate ? new Date(s.fsrsFitDate).toLocaleString() : "?";
        const loss = s.fsrsFitLoss != null ? s.fsrsFitLoss.toFixed(5) : "?";
        const base = s.fsrsFitBaselineLoss != null ? s.fsrsFitBaselineLoss.toFixed(5) : "?";
        const n = s.fsrsFitSamples ?? "?";
        lines.push(`Using fitted weights — fit on ${n} samples on ${date}.`);
        lines.push(`Loss: ${loss} (default-weights baseline: ${base}).`);
      } else {
        lines.push("Using built-in default FSRS-6 weights.");
      }
      for (const line of lines) statusEl.createDiv({ text: line });
    };
    renderStatus();

    new Setting(containerEl)
      .setName("Auto-optimize")
      .setDesc(`Re-fit weights automatically on startup once ${FSRS_AUTO_REFIT_NEW_SAMPLES} new reviews accumulate since the last fit.`)
      .addToggle(t =>
        t.setValue(s.fsrsAutoOptimize).onChange(async (v) => { s.fsrsAutoOptimize = v; await save(); }));

    new Setting(containerEl)
      .setName("Fitted weights")
      .setDesc("Go back to the built-in FSRS weights. If Auto-optimize is on, it fits new ones the next time Obsidian starts.")
      .addButton(b => b
        .setButtonText("Reset to defaults")
        .onClick(async () => {
          s.fsrsWeights = null;
          s.fsrsFitLoss = null;
          s.fsrsFitBaselineLoss = null;
          s.fsrsFitDate = null;
          s.fsrsFitSamples = null;
          await save();
          setFSRSWeights(null);
          this.plugin.updateBadge();
          renderStatus();
        }));
  }
}
