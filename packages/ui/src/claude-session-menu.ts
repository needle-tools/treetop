import type { SessionMenuItem } from "./SessionMenu.svelte";
import {
  CLAUDE_MODEL_ALIASES,
  CLAUDE_EFFORT_LEVELS,
  claudeModelAlias,
} from "./storage";

/** SVG path glyphs (24×24 viewBox), rendered via SessionMenu's iconSvg
 *  slot so the menu never falls back to emoji. */
// AI "sparkle" four-point star (same mark as ICONS.ai) — the model picker.
const SPARKLE_PATH =
  "M12 1l2.35 8.65L23 12l-8.65 2.35L12 23l-2.35-8.65L1 12l8.65-2.35z";
// Lucide "zap" lightning bolt — the effort picker.
const ZAP_PATH =
  "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z";

/** Speedometer geometry (24×24 viewBox, vertically centred). The coloured
 *  arc sweeps the top semicircle from the left (min) toward the right
 *  (max), filling a larger fraction as the effort level rises. */
const G_CX = 12;
const G_CY = 17.25;
const G_R_OUTER = 10.5;
const G_R_INNER = 6.5;

function polar(r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  // SVG y grows downward, so negate the sine to sweep over the top.
  return [G_CX + r * Math.cos(a), G_CY - r * Math.sin(a)];
}
const r2 = (n: number) => Math.round(n * 100) / 100;

/** A filled annular sector ("gauge arc") covering `fraction` (0..1) of the
 *  top semicircle, anchored at the left (min) end. Single closed path so
 *  it renders solid through SessionMenu's filled-icon slot. */
function gaugeArcPath(fraction: number): string {
  const f = Math.max(0, Math.min(1, fraction));
  const startDeg = 180; // left end (min)
  const endDeg = 180 * (1 - f); // sweeps toward 0° (right / max)
  const [ox1, oy1] = polar(G_R_OUTER, startDeg);
  const [ox2, oy2] = polar(G_R_OUTER, endDeg);
  const [ix2, iy2] = polar(G_R_INNER, endDeg);
  const [ix1, iy1] = polar(G_R_INNER, startDeg);
  return (
    `M${r2(ox1)} ${r2(oy1)}` +
    `A${G_R_OUTER} ${G_R_OUTER} 0 0 1 ${r2(ox2)} ${r2(oy2)}` +
    `L${r2(ix2)} ${r2(iy2)}` +
    `A${G_R_INNER} ${G_R_INNER} 0 0 0 ${r2(ix1)} ${r2(iy1)}Z`
  );
}

const EFFORT_META: Record<string, { fraction: number; color: string }> = {
  low: { fraction: 0.2, color: "#6cc070" },
  medium: { fraction: 0.4, color: "#c9c24a" },
  high: { fraction: 0.6, color: "#e0a13a" },
  xhigh: { fraction: 0.8, color: "#e07b3a" },
  max: { fraction: 1, color: "#e0533a" },
};

/** The full gauge sweep, drawn dim/neutral behind the coloured fill so the
 *  glyph reads as a gauge (not a floating sliver) even at low effort. */
const GAUGE_TRACK = gaugeArcPath(1);

/** The colour-coded gauge glyph for an effort level — the same mark the
 *  Effort menu uses. `trackPaths` is the full dim sweep; `paths` is the
 *  coloured fill up to the level. Returned for reuse in the agent pill
 *  (shown after the model name). Returns undefined for an unset/unknown
 *  effort, so the pill simply omits the icon on the default. */
export function effortIcon(
  effort: string | undefined,
): { trackPaths: string[]; paths: string[]; color: string } | undefined {
  if (!effort) return undefined;
  const meta = EFFORT_META[effort];
  if (!meta) return undefined;
  return {
    trackPaths: [GAUGE_TRACK],
    paths: [gaugeArcPath(meta.fraction)],
    color: meta.color,
  };
}

/** Builds the "Claude: Model" + "Claude: Effort" submenu entries for a
 *  Claude session's header burger. Shared by NewSessionCol (brand-new
 *  TUI) and SessionView (resumed TUI) so the two surfaces never drift.
 *  The option currently enabled for the session carries a trailing check:
 *
 *   - model: the persisted `currentModel` override wins; when absent we
 *     fall back to the tier alias of the model the JSONL reports
 *     (`detectedModel`), so a session that's running on its default model
 *     still shows which tier is live.
 *   - effort: there's no detection channel for effort, so only an explicit
 *     `currentEffort` override is ticked. Levels are listed high→low.
 *
 *  Picking an item is what triggers the "restart via resume" — the
 *  callbacks just persist the choice; the caller re-spawns. */
export function claudeSessionMenuItems(opts: {
  currentModel: string | undefined;
  detectedModel: string | undefined;
  currentEffort: string | undefined;
  onPickModel: (model: string) => void;
  onPickEffort: (effort: string) => void;
}): SessionMenuItem[] {
  const activeModel = opts.currentModel ?? claudeModelAlias(opts.detectedModel);
  // High effort at the top, low at the bottom.
  const effortsHighToLow = [...CLAUDE_EFFORT_LEVELS].reverse();
  return [
    {
      kind: "submenu",
      label: "Claude: Model",
      iconSvg: [SPARKLE_PATH],
      iconFilled: true,
      title:
        "Switch the model for this Claude session — restarts it via resume",
      children: CLAUDE_MODEL_ALIASES.map((m) => ({
        kind: "action" as const,
        label: m,
        selected: activeModel === m,
        title: `Use ${m} for this session`,
        onSelect: () => opts.onPickModel(m),
      })),
    },
    {
      kind: "submenu",
      label: "Claude: Effort",
      iconSvg: [ZAP_PATH],
      iconFilled: true,
      title:
        "Set the reasoning effort for this Claude session — restarts it via resume",
      children: effortsHighToLow.map((e) => {
        const meta = EFFORT_META[e]!;
        return {
          kind: "action" as const,
          label: e,
          iconTrackPaths: [GAUGE_TRACK],
          iconSvg: [gaugeArcPath(meta.fraction)],
          iconFilled: true,
          iconColor: meta.color,
          selected: opts.currentEffort === e,
          title: `Set effort to ${e}`,
          onSelect: () => opts.onPickEffort(e),
        };
      }),
    },
  ];
}

/** One selectable option in an agent-settings group. `selected` marks the
 *  value currently in effect; `icon` (optional) carries the same gauge
 *  glyph the menu/pill use (track + coloured fill). */
export interface AgentSettingOption {
  value: string;
  label: string;
  selected: boolean;
  icon?: { trackPaths: string[]; paths: string[]; color: string };
  title?: string;
}
/** A labelled group of mutually-exclusive options (e.g. Model, Effort). */
export interface AgentSettingGroup {
  key: string;
  label: string;
  options: AgentSettingOption[];
  onPick: (value: string) => void;
}

/** The agent-pill settings-popover model for a Claude session. Mirrors
 *  `claudeSessionMenuItems` (same constants, same active-state rules, same
 *  effort gauge + high→low order) so the popover and the burger menu can't
 *  drift — it's just a flatter, more visual shape for the popover UI. */
export function claudeAgentSettings(opts: {
  currentModel: string | undefined;
  detectedModel: string | undefined;
  currentEffort: string | undefined;
  onPickModel: (model: string) => void;
  onPickEffort: (effort: string) => void;
}): AgentSettingGroup[] {
  const activeModel = opts.currentModel ?? claudeModelAlias(opts.detectedModel);
  return [
    {
      key: "model",
      label: "Model",
      onPick: opts.onPickModel,
      options: CLAUDE_MODEL_ALIASES.map((m) => ({
        value: m,
        label: m,
        selected: activeModel === m,
      })),
    },
    {
      key: "effort",
      label: "Effort",
      onPick: opts.onPickEffort,
      // Low → max (ascending), so the gauge fill grows left-to-right like a
      // real speedometer. (The burger menu lists them high→low instead.)
      options: CLAUDE_EFFORT_LEVELS.map((e) => ({
        value: e,
        label: e,
        selected: opts.currentEffort === e,
        icon: effortIcon(e),
      })),
    },
  ];
}

export interface CodexModelInfo {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name?: string; description?: string }[];
  defaultServiceTier?: string;
  additionalSpeedTiers?: string[];
}

export function shouldLoadCodexModelCatalog(opts: {
  agent: string;
  cwd: string | null | undefined;
}): boolean {
  return opts.agent === "codex" && !!opts.cwd?.trim();
}

export function codexModelValue(m: CodexModelInfo): string {
  return m.id || m.model || "";
}

function codexModelLabel(m: CodexModelInfo): string {
  return m.displayName || m.model || m.id;
}

function defaultCodexModel(
  models: readonly CodexModelInfo[],
): CodexModelInfo | undefined {
  return models.find((m) => m.isDefault);
}

export function uniqueCodexModels(opts: {
  models: readonly CodexModelInfo[];
  detectedModel?: string;
  currentModel?: string;
}): CodexModelInfo[] {
  const byValue = new Map<string, CodexModelInfo>();
  for (const m of opts.models) {
    if (m.hidden) continue;
    byValue.set(codexModelValue(m), m);
  }
  if (opts.detectedModel && !byValue.has(opts.detectedModel)) {
    byValue.set(opts.detectedModel, {
      id: opts.detectedModel,
      displayName: opts.detectedModel,
    });
  }
  if (opts.currentModel && !byValue.has(opts.currentModel)) {
    byValue.set(opts.currentModel, {
      id: opts.currentModel,
      displayName: opts.currentModel,
    });
  }
  return [...byValue.values()].filter((m) => !!codexModelValue(m));
}

function cleanCodexModel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Terminal model choices can change inside Codex independently of launch settings.
 * Visual sessions keep showing their selected model for the next turn. */
export function codexSessionModelLabel(opts: {
  mode: "read" | "terminal";
  selectedModel?: string;
  detectedModel?: string;
}): string {
  const selected = cleanCodexModel(opts.selectedModel);
  const detected = cleanCodexModel(opts.detectedModel);
  return (opts.mode === "terminal" ? detected ?? selected : selected ?? detected) ?? "Codex App";
}

export function resolveCodexSessionModel(opts: {
  overrideModel?: string;
  detectedModel?: string;
  savedModel?: string;
}): string {
  if (opts.overrideModel !== undefined) return opts.overrideModel.trim();
  return (
    cleanCodexModel(opts.detectedModel) ?? cleanCodexModel(opts.savedModel) ?? ""
  );
}

const CODEX_EFFORT_LABELS: Record<string, string> = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "extra high",
  max: "max",
  ultra: "ultra",
};

function codexEffortLabel(value: string): string {
  return CODEX_EFFORT_LABELS[value] ?? value;
}

function codexReasoningOptions(opts: {
  currentEffort: string;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: readonly string[] | undefined;
}): AgentSettingOption[] {
  const defaultLabel = opts.defaultReasoningEffort
    ? codexEffortLabel(opts.defaultReasoningEffort)
    : "";
  const values = [...(opts.supportedReasoningEfforts ?? [])].filter(Boolean);
  if (opts.currentEffort && !values.includes(opts.currentEffort)) {
    values.push(opts.currentEffort);
  }
  return [
    {
      value: "",
      label: defaultLabel ? `Default (${defaultLabel})` : "Default",
      selected: !opts.currentEffort,
      title: defaultLabel
        ? `Uses the app-server default reasoning effort for this model, currently ${defaultLabel}`
        : "Uses the app-server default reasoning effort for this model",
    },
    ...values.map((value) => ({
      value,
      label: codexEffortLabel(value),
      selected: opts.currentEffort === value,
    })),
  ];
}

function codexServiceTierLabel(value: string): string {
  if (value === "priority") return "fast";
  return value;
}

function codexServiceTierOptions(opts: {
  currentServiceTier: string;
  defaultServiceTier: string;
  serviceTiers: readonly { id: string; name?: string; description?: string }[] | undefined;
  additionalSpeedTiers: readonly string[] | undefined;
}): AgentSettingOption[] {
  const byId = new Map<
    string,
    { id: string; name?: string; description?: string }
  >();
  for (const tier of opts.serviceTiers ?? []) {
    if (tier.id) byId.set(tier.id, tier);
  }
  for (const id of opts.additionalSpeedTiers ?? []) {
    if (id && !byId.has(id)) byId.set(id, { id });
  }
  if (opts.defaultServiceTier && !byId.has(opts.defaultServiceTier)) {
    byId.set(opts.defaultServiceTier, { id: opts.defaultServiceTier });
  }
  if (opts.currentServiceTier && !byId.has(opts.currentServiceTier)) {
    byId.set(opts.currentServiceTier, { id: opts.currentServiceTier });
  }
  const defaultLabel = opts.defaultServiceTier
    ? codexServiceTierLabel(opts.defaultServiceTier)
    : "";
  return [
    {
      value: "",
      label: defaultLabel ? `Default (${defaultLabel})` : "Default",
      selected: !opts.currentServiceTier,
      title: defaultLabel
        ? `Uses the app-server default speed for this model, currently ${defaultLabel}`
        : "Uses the app-server default speed for this model",
    },
    ...[...byId.values()].map((tier) => ({
      value: tier.id,
      label: tier.name || codexServiceTierLabel(tier.id),
      selected: opts.currentServiceTier === tier.id,
      title: tier.description,
    })),
  ];
}

export const CODEX_SUMMARY_LEVELS = [
  "auto",
  "concise",
  "detailed",
  "none",
] as const;

export const CODEX_SANDBOX_OPTIONS = [
  { value: "readOnly", label: "Read-only" },
  { value: "workspaceWrite", label: "Workspace" },
  { value: "dangerFullAccess", label: "Full access" },
] as const;

export const CODEX_APPROVAL_OPTIONS = [
  { value: "untrusted", label: "Strict" },
  { value: "on-request", label: "Ask" },
  { value: "on-failure", label: "On failure" },
  { value: "never", label: "Never" },
] as const;

export const CODEX_ACCESS_PRESETS = [
  {
    value: "readOnly|on-request",
    label: "Read-only · ask",
    sandbox: "readOnly",
    approval: "on-request",
  },
  {
    value: "workspaceWrite|on-request",
    label: "Workspace · ask",
    sandbox: "workspaceWrite",
    approval: "on-request",
  },
  {
    value: "workspaceWrite|on-failure",
    label: "Workspace · on failure",
    sandbox: "workspaceWrite",
    approval: "on-failure",
  },
  {
    value: "workspaceWrite|never",
    label: "Workspace · never ask",
    sandbox: "workspaceWrite",
    approval: "never",
  },
  {
    value: "dangerFullAccess|on-request",
    label: "Full access · ask",
    sandbox: "dangerFullAccess",
    approval: "on-request",
  },
  {
    value: "dangerFullAccess|never",
    label: "Full access · never ask",
    sandbox: "dangerFullAccess",
    approval: "never",
  },
] as const;

export function codexAccessValue(sandbox: string, approval: string): string {
  return `${sandbox}|${approval}`;
}

export function parseCodexAccessValue(
  value: string,
): { sandbox: string; approval: string } | undefined {
  const [sandbox, approval, extra] = value.split("|");
  if (!sandbox || !approval || extra !== undefined) return undefined;
  return { sandbox, approval };
}

export function codexAccessOptions(opts: {
  currentSandbox: string;
  currentApproval: string;
  currentReviewer?: string;
}): AgentSettingOption[] {
  const current = codexAccessValue(opts.currentSandbox, opts.currentApproval);
  const presets = CODEX_ACCESS_PRESETS.map((preset) => ({
    value: preset.value,
    label: preset.label,
    selected: current === preset.value,
  }));
  if (presets.some((p) => p.selected)) return presets;
  return [
    {
      value: current,
      label: `Custom · ${opts.currentSandbox} / ${opts.currentApproval}`,
      selected: true,
    },
    ...presets,
  ];
}

export function codexAgentSettings(opts: {
  terminal?: boolean;
  models: readonly CodexModelInfo[];
  modelsAwaitingRestart?: readonly string[];
  detectedModel?: string;
  currentModel: string;
  modelsLoading: boolean;
  modelsError: string;
  currentEffort: string;
  currentServiceTier: string;
  currentSummary: string;
  currentSandbox: string;
  currentApproval: string;
  currentReviewer?: string;
  onPickModel: (model: string) => void;
  onPickEffort: (effort: string) => void;
  onPickServiceTier: (serviceTier: string) => void;
  onPickSummary: (summary: string) => void;
  onPickSandbox: (sandbox: string) => void;
  onPickApproval: (approval: string) => void;
  onPickReviewer?: (reviewer: string) => void;
}): AgentSettingGroup[] {
  const defaultModel = defaultCodexModel(opts.models);
  const defaultModelLabel = defaultModel ? codexModelLabel(defaultModel) : "";
  const currentModelInfo =
    opts.models.find((m) => codexModelValue(m) === opts.currentModel) ??
    (!opts.currentModel ? defaultModel : undefined);
  const defaultReasoningEffort =
    currentModelInfo?.defaultReasoningEffort ??
    defaultModel?.defaultReasoningEffort ??
    "";
  const supportedReasoningEfforts =
    currentModelInfo?.supportedReasoningEfforts ??
    defaultModel?.supportedReasoningEfforts;
  const defaultServiceTier =
    currentModelInfo?.defaultServiceTier ??
    defaultModel?.defaultServiceTier ??
    "";
  const serviceTiers =
    currentModelInfo?.serviceTiers ?? defaultModel?.serviceTiers;
  const additionalSpeedTiers =
    currentModelInfo?.additionalSpeedTiers ??
    defaultModel?.additionalSpeedTiers;
  const modelOptions = uniqueCodexModels({
    models: opts.models,
    detectedModel: opts.detectedModel,
    currentModel: opts.currentModel,
  })
    .filter(model => !opts.modelsAwaitingRestart?.includes(codexModelValue(model)))
    .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault))
    .map((m) => {
      const value = codexModelValue(m);
      return {
        value,
        label: codexModelLabel(m),
        selected:
          opts.currentModel === value ||
          (!opts.currentModel &&
            (value === opts.detectedModel || (!opts.terminal && m.isDefault === true))),
        title: m.description,
      };
    });
  return [
    {
      key: "codex-model",
      label: opts.modelsLoading
        ? "Model"
        : opts.modelsError
          ? "Model unavailable"
          : "Model",
      onPick: opts.onPickModel,
      options: [
        ...(!opts.terminal
          ? [
              {
                value: "",
                label: defaultModelLabel
                  ? `Default (${defaultModelLabel})`
                  : "Default",
                selected: !opts.currentModel,
                title: defaultModelLabel
                  ? `Uses the app-server default model, currently ${defaultModelLabel}`
                  : "Uses the app-server default model",
              },
            ]
          : []),
        ...modelOptions,
      ],
    },
    {
      key: "codex-effort",
      label: "Reasoning",
      onPick: opts.onPickEffort,
      options: codexReasoningOptions({
        currentEffort: opts.currentEffort,
        defaultReasoningEffort,
        supportedReasoningEfforts,
      }),
    },
    {
      key: "codex-service-tier",
      label: "Speed",
      onPick: opts.onPickServiceTier,
      options: codexServiceTierOptions({
        currentServiceTier: opts.currentServiceTier,
        defaultServiceTier,
        serviceTiers,
        additionalSpeedTiers,
      }),
    },
    ...(!opts.terminal
      ? [
          {
            key: "codex-summary",
            label: "Summary",
            onPick: opts.onPickSummary,
            options: CODEX_SUMMARY_LEVELS.map((value) => ({
              value,
              label: value,
              selected: opts.currentSummary === value,
            })),
          },
          {
            key: "codex-sandbox",
            label: "Sandbox",
            onPick: opts.onPickSandbox,
            options: CODEX_SANDBOX_OPTIONS.map((opt) => ({
              ...opt,
              selected: opts.currentSandbox === opt.value,
            })),
          },
          {
            key: "codex-approval",
            label: "Approvals",
            onPick: opts.onPickApproval,
            options: CODEX_APPROVAL_OPTIONS.map((opt) => ({
              ...opt,
              selected: opts.currentApproval === opt.value,
            })),
          },
        ]
      : []),
    ...(opts.onPickReviewer
      ? [
          {
            key: "codex-reviewer",
            label: "Approval reviewer",
            onPick: opts.onPickReviewer,
            options: [
              {
                value: "",
                label: "Default",
                title: "Use the Codex configuration",
              },
              {
                value: "user",
                label: "Ask me",
                title: "Send approval requests to you",
              },
              {
                value: "auto_review",
                label: "Approve for me",
                title:
                  "Codex reviews eligible approval requests; sandbox restrictions still apply",
              },
            ].map((option) => ({
              ...option,
              selected: (opts.currentReviewer ?? "") === option.value,
            })),
          },
        ]
      : []),
  ];
}
