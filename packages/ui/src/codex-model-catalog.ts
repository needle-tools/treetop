import { apiUrl } from "./api";
import type { CodexModelInfo } from "./claude-session-menu";

export interface CodexModelsResult {
  models: CodexModelInfo[];
  modelsAwaitingRestart: string[];
  error: string;
}

type CodexModelSurface = "terminal" | "app-server";

const codexModelsInFlight = new Map<string, Promise<CodexModelsResult>>();

export function codexModelsCacheKey(
  daemonId: string | undefined,
  cwd: string,
  surface: CodexModelSurface = "terminal",
): string {
  return `${daemonId ?? ""}\0${cwd}\0${surface}`;
}

export async function loadSharedCodexModels(
  daemonId: string | undefined,
  cwd: string,
  surface: CodexModelSurface = "terminal",
): Promise<CodexModelsResult> {
  const key = codexModelsCacheKey(daemonId, cwd, surface);
  const inFlight = codexModelsInFlight.get(key);
  if (inFlight) return inFlight;
  const promise = (async () => {
    try {
      const qs = new URLSearchParams({ cwd });
      if (surface === "app-server") qs.set("surface", surface);
      const res = await fetch(
        apiUrl(`/api/codex-app/models?${qs.toString()}`, daemonId),
      );
      const body = (await res.json().catch(() => null)) as {
        models?: CodexModelInfo[];
        modelsAwaitingRestart?: string[];
        error?: string;
      } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      const result = {
        models: Array.isArray(body?.models) ? body.models : [],
        modelsAwaitingRestart: Array.isArray(body?.modelsAwaitingRestart) ? body.modelsAwaitingRestart : [],
        error: "",
      };
      return result;
    } catch (e) {
      return {
        models: [],
        modelsAwaitingRestart: [],
        error: e instanceof Error ? e.message : String(e),
      };
    } finally {
      codexModelsInFlight.delete(key);
    }
  })();
  codexModelsInFlight.set(key, promise);
  return promise;
}
