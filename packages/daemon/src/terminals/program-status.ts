import type { TerminalProgramStatus } from "./types";

// Program Status Protocol, revision 0.4.
// https://www.superlogical.com/rex/docs/build/program-status
// Including capabilities also makes the reply distinct from a query if the
// PTY is in an input mode that echoes it.
export const PROGRAM_STATUS_QUERY_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
const MAX_SEQUENCE = 4096;
const MAX_RECORDS = 256;
const PREFIX = "7501;";
const PROMPT_PREFIX = "133;";
const ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Prefer live blockers and work over retained results. Among equal states,
// show the most recently updated record.
const statePriority = { idle: 0, done: 1, error: 2, working: 3, blocked: 4 };

type Report = TerminalProgramStatus | { id: string; state: "clear" };

function decodeText(
  encoded: string,
  encodedLimit: number,
  decodedLimit: number,
): string {
  if (
    encoded.length > encodedLimit ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
  ) {
    throw new Error("Invalid status text");
  }
  const bytes = Buffer.from(encoded, "base64");
  const canonical = bytes.toString("base64");
  if (
    bytes.length > decodedLimit ||
    (encoded !== canonical && encoded !== canonical.replace(/=+$/, ""))
  ) {
    throw new Error("Invalid status text");
  }
  const text = decoder.decode(bytes);
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(text))
    throw new Error("Control character in status text");
  return text.replace(/[\p{Bidi_Control}\u200b\u2060\ufeff]/gu, "");
}

function parseReport(body: string): Report | undefined {
  const pairs = new Map<string, string>();
  for (const pair of body.split(":")) {
    const equals = pair.indexOf("=");
    if (equals < 0) continue;
    const key = pair.slice(0, equals).trim();
    if (key.length > 16) return;
    const value = pair.slice(equals + 1).trim();
    if (/^[a-z]+$/.test(key) && /^[A-Za-z0-9_.,+/=-]*$/.test(value))
      pairs.set(key, value);
  }
  const state = pairs.get("state");
  if (
    state !== "idle" &&
    state !== "working" &&
    state !== "blocked" &&
    state !== "done" &&
    state !== "error" &&
    state !== "clear"
  )
    return;
  const recordId = pairs.get("id");
  if (recordId !== undefined) {
    const segments = recordId.split("/");
    if (
      recordId.length > 128 ||
      segments.length > 8 ||
      !segments.every((segment) => ID_SEGMENT.test(segment))
    )
      return;
  }
  const id = recordId ?? "";
  const app = pairs.get("app");
  if (app && app.length > 32) return;
  const title = pairs.get("title");
  const msg = pairs.get("msg");
  try {
    const decodedTitle =
      title === undefined ? undefined : decodeText(title, 256, 192);
    const decodedMsg =
      msg === undefined ? undefined : decodeText(msg, 2732, 2048);
    if (state === "clear") return { id, state };
    const kind = pairs.get("kind");
    const progress = pairs.get("progress");
    return {
      id,
      state,
      ...(app && ID_SEGMENT.test(app) ? { app } : {}),
      ...(state === "blocked" &&
      (kind === "permission" || kind === "question" || kind === "auth")
        ? { kind }
        : {}),
      ...((state === "working" || state === "blocked") &&
      progress &&
      /^\d+$/.test(progress) &&
      Number(progress) <= 100
        ? { progress: Number(progress) }
        : {}),
      ...(decodedTitle === undefined ? {} : { title: decodedTitle }),
      ...(decodedMsg === undefined ? {} : { msg: decodedMsg }),
    };
  } catch {
    return;
  }
}

const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x5c; // backslash after ESC

/** Observe live PTY bytes once, independently of terminal painting and replay. */
export class ProgramStatusTracker {
  private mode:
    | "ground"
    | "escape"
    | "osc"
    | "osc-escape"
    | "string"
    | "string-escape" = "ground";
  private osc: string | null = null;
  private ordinaryOsc = false;
  private readonly records = new Map<string, TerminalProgramStatus>();
  private dirty = false;
  private summary: TerminalProgramStatus | null = null;
  private boundary = 0;

  /** Offset after the last accepted status boundary in the most recent batch. */
  get fallbackStart(): number {
    return this.boundary;
  }

  /** Returns whether ordinary output follows the most recent status boundary. */
  observe(bytes: Uint8Array, reply: () => void): boolean {
    this.boundary = 0;
    let ordinaryOutput = false;
    for (let i = 0; i < bytes.length; i += 1) {
      if (this.mode === "ground") {
        const escapeAt = bytes.indexOf(ESC, i);
        if (escapeAt < 0) return true;
        if (escapeAt > i) ordinaryOutput = true;
        i = escapeAt;
        this.mode = "escape";
        continue;
      }
      const byte = bytes[i]!;
      let effect: "ordinary" | "boundary" | undefined;
      if (byte === 0x18 || byte === 0x1a) {
        // CAN / SUB cancel a control string
        this.mode = "ground";
        this.osc = null;
      } else if (this.mode === "string" || this.mode === "string-escape") {
        ordinaryOutput = true;
        // DCS/SOS/PM/APC payloads are opaque, including doubled escapes in DCS.
        this.mode =
          this.mode === "string-escape"
            ? byte === ST
              ? "ground"
              : "string"
            : byte === ESC
              ? "string-escape"
              : "string";
      } else if (this.mode === "osc" || this.mode === "osc-escape") {
        if (this.ordinaryOsc) ordinaryOutput = true;
        if (
          (this.mode === "osc" && byte === BEL) ||
          (this.mode === "osc-escape" && byte === ST)
        ) {
          if (this.finishOsc(this.mode === "osc" ? 1 : 2, reply))
            effect = "boundary";
        } else if (this.mode === "osc" && byte === ESC) {
          this.mode = "osc-escape";
        } else if (this.mode === "osc-escape") {
          this.osc = null;
          effect = this.escape(byte);
        } else if (this.osc !== null) {
          this.osc += String.fromCharCode(byte);
          if (
            this.osc.length <= PREFIX.length &&
            !PREFIX.startsWith(this.osc) &&
            !PROMPT_PREFIX.startsWith(this.osc) &&
            !this.osc.startsWith(PROMPT_PREFIX)
          ) {
            this.ordinaryOsc = true;
            ordinaryOutput = true;
            this.osc = null;
          } else if (this.osc.length + 3 > MAX_SEQUENCE) this.osc = null;
        }
      } else {
        effect = this.escape(byte);
      }
      if (effect === "boundary") {
        this.boundary = i + 1;
        ordinaryOutput = false;
      } else if (effect === "ordinary") {
        ordinaryOutput = true;
      }
    }
    return ordinaryOutput;
  }

  private escape(byte: number): "ordinary" | "boundary" | undefined {
    switch (byte) {
      case ESC:
        this.mode = "escape";
        return;
      case 0x5d:
        this.mode = "osc";
        this.osc = "";
        this.ordinaryOsc = false;
        return;
      case 0x50: // DCS
      case 0x58: // SOS
      case 0x5e: // PM
      case 0x5f: // APC
        this.mode = "string";
        return "ordinary";
      case 0x63: {
        // RIS, full terminal reset
        const changed = this.records.size > 0;
        this.dirty ||= changed;
        this.records.clear();
        this.mode = "ground";
        return changed ? "boundary" : undefined;
      }
      default:
        this.mode = "ground";
        return "ordinary";
    }
  }

  // An accepted report ends the preceding activity window. Only subsequent
  // ordinary bytes can start fallback activity after its records clear.
  private finishOsc(terminatorBytes: number, reply: () => void): boolean {
    const sequence = this.osc;
    this.osc = null;
    this.mode = "ground";
    if (
      sequence === null ||
      sequence.length + 2 + terminatorBytes > MAX_SEQUENCE
    )
      return false;
    if (sequence.startsWith(PROMPT_PREFIX)) {
      return /^133;A(?:;|$)/.test(sequence) && this.clearTransient();
    }
    if (!sequence.startsWith(PREFIX)) return false;
    const body = sequence.slice(PREFIX.length);
    if (body === "?") {
      reply();
      return false;
    }
    const report = parseReport(body);
    if (!report) return false;
    if (report.state === "clear") {
      let changed = false;
      for (const id of this.records.keys()) {
        if (!report.id || id === report.id || id.startsWith(`${report.id}/`)) {
          this.records.delete(id);
          changed = true;
        }
      }
      this.dirty ||= changed;
      return changed;
    }
    this.records.delete(report.id);
    this.records.set(report.id, report);
    if (this.records.size > MAX_RECORDS)
      this.records.delete(this.records.keys().next().value!);
    this.dirty = true;
    return true;
  }

  clearTransient(): boolean {
    let changed = false;
    for (const [id, record] of this.records) {
      if (record.state !== "done" && record.state !== "error") {
        this.records.delete(id);
        changed = true;
      }
    }
    this.dirty ||= changed;
    return changed;
  }

  get status(): TerminalProgramStatus | null {
    if (!this.dirty) return this.summary;
    this.dirty = false;
    let next: TerminalProgramStatus | null = null;
    for (const candidate of this.records.values()) {
      if (!next || statePriority[candidate.state] >= statePriority[next.state])
        next = candidate;
    }
    if (next && !next.app && next.id) {
      const segments = next.id.split("/");
      while (segments.length > 0) {
        segments.pop();
        const app = this.records.get(segments.join("/"))?.app;
        if (app) {
          next = { ...next, app };
          break;
        }
      }
    }
    const previous = this.summary;
    if (
      next &&
      previous &&
      next.id === previous.id &&
      next.state === previous.state &&
      next.app === previous.app &&
      next.kind === previous.kind &&
      next.progress === previous.progress &&
      next.title === previous.title &&
      next.msg === previous.msg
    )
      return previous;
    return (this.summary = next);
  }
}
