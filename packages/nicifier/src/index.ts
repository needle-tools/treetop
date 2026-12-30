export * from "./core/index.js";
export * from "./codex-transcript.js";
export * from "./model-pricing.js";
export * from "./session-context.js";
export * from "./tool-preview.js";
export * from "./work-overview.js";
export * from "./subagent-usage.js";

/** Claude can interleave these instructions with real user text. Only
 * strip them when selecting a prompt for the index or a short preview. */
export function claudePromptExcerpt(text: string): string {
  if (/^\s*<task-notification(?:\s|>)/.test(text)) return "";
  return text.replace(
    /\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]/g,
    "",
  ).trim();
}
