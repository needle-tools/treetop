#!/usr/bin/env bun
/**
 * Stops private details from getting into this public repository: home
 * folders, Tailscale addresses, cloud drive accounts, and the names listed in
 * `.git/private-names` (one per line, `#` for comments). That file is on each
 * person's own machine and can't be committed. In CI the same list comes from
 * the PRIVATE_NAMES secret.
 *
 *   bun scripts/check-private.ts --staged          what's about to be committed
 *   bun scripts/check-private.ts --message FILE    a commit message
 *   bun scripts/check-private.ts --range A..B      every commit in between
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Made-up people whose home folders are fine to write down. */
const MADE_UP = new Set(
  (
    "me you user username name test tester runner jordan taylor taylo alice bob joe dev " +
    "u m x foo bar example sanitized supergit root shared public default desktop needle app node ubuntu"
  ).split(" "),
);

export interface Hit {
  rule: string;
  text: string;
}
export interface Line {
  file: string;
  line: number;
  text: string;
}

const RULES: {
  rule: string;
  find: RegExp;
  fine?: (m: RegExpMatchArray) => boolean;
}[] = [
  {
    rule: "home folder",
    find: /(?:\/Users\/|\/home\/|\\+Users\\+|-Users-)([A-Za-z][\w.]*)/g,
    fine: (m) => MADE_UP.has(m[1]!.toLowerCase()),
  },
  {
    // 100.64.0.0/10. The start of it is what our tests use.
    rule: "Tailscale address",
    find: /(?<![\d.])100\.(\d{1,3})\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/g,
    fine: (m) => Number(m[1]) <= 64 || Number(m[1]) > 127,
  },
  { rule: "Tailscale name", find: /[\w-]+\.[\w-]+\.ts\.net\b/g },
  {
    rule: "cloud drive account",
    find: /(?:GoogleDrive|OneDrive|Dropbox)-[\w.+-]+@([\w.-]+)/g,
    fine: (m) => /(?:^|\.)example\.(?:com|org|net|test)$/.test(m[1]!),
  },
];

/** Built once per list: there are many lines to look at. */
const patterns = new WeakMap<string[], RegExp[]>();
function patternsOf(names: string[]): RegExp[] {
  let known = patterns.get(names);
  if (!known) {
    known = names.map((name) => {
      const word = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "giu");
    });
    patterns.set(names, known);
  }
  return known;
}

export function findPrivate(text: string, names: string[]): Hit[] {
  const hits: Hit[] = [];
  for (const { rule, find, fine } of RULES)
    for (const m of text.matchAll(find))
      if (!fine?.(m)) hits.push({ rule, text: m[0] });
  for (const find of patternsOf(names))
    for (const m of text.matchAll(find))
      hits.push({ rule: "private name", text: m[0] });
  return hits;
}

export function parseNames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

/** The lines a diff adds. Hunks say how long they are, so no line is taken for a header. */
export function addedLines(diff: string): Line[] {
  const out: Line[] = [];
  let file = "";
  let line = 0;
  let removed = 0;
  let added = 0;
  for (const text of diff.split("\n")) {
    if (removed > 0 && text.startsWith("-")) removed--;
    else if (added > 0 && text.startsWith("+")) {
      out.push({ file, line: line++, text: text.slice(1) });
      added--;
    } else if (text.startsWith("+++ ")) {
      file = text
        .slice(4)
        .replace(/^"?b\//, "")
        .replace(/["\t]+$/, "");
    } else {
      const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (m) {
        removed = Number(m[1] ?? 1);
        line = Number(m[2]);
        added = Number(m[3] ?? 1);
      }
    }
  }
  return out;
}

function git(...args: string[]): string {
  const p = Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args]);
  if (p.exitCode !== 0) {
    console.error(p.stderr.toString().trim());
    process.exit(2);
  }
  return p.stdout.toString();
}

function privateNames(): string[] {
  const path = resolve(
    git("rev-parse", "--git-common-dir").trim(),
    "private-names",
  );
  const own = existsSync(path) ? readFileSync(path, "utf8") : "";
  return parseNames(`${own}\n${process.env.PRIVATE_NAMES ?? ""}`);
}

function main(args: string[]): number {
  const [mode, value] = args;
  const show = [
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    "--diff-filter=ACM",
  ];
  const lines: Line[] = [];
  const addPaths = (paths: string) => {
    for (const path of new Set(paths.split("\0")))
      if (path.trim())
        lines.push({ file: path.trim(), line: 0, text: path.trim() });
  };
  if (mode === "--staged") {
    lines.push(...addedLines(git("diff", "--cached", ...show)));
    addPaths(
      git(
        "diff",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=A",
      ),
    );
  } else if (mode === "--message" && value) {
    // Lines starting with # are git's own notes, unless the person changed that.
    const text = readFileSync(value, "utf8").split(/^# -+ >8 -+$/m)[0]!;
    text.split("\n").forEach((text, i) => {
      if (!text.startsWith("#"))
        lines.push({ file: "commit message", line: i + 1, text });
    });
  } else if (mode === "--range" && value) {
    lines.push(
      ...addedLines(
        git(
          "log",
          "-p",
          "-m",
          "--first-parent",
          "--format=",
          ...show,
          value,
          "--",
        ),
      ),
    );
    addPaths(
      git(
        "log",
        "--format=",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=A",
        value,
        "--",
      ),
    );
    git("log", "--format=%B", value, "--")
      .split("\n")
      .forEach((text) => lines.push({ file: "commit message", line: 0, text }));
  } else {
    console.error("Use --staged, --message FILE or --range A..B");
    return 2;
  }
  const names = privateNames();
  // The logs of a public repository are public as well.
  const open = !process.env.CI;
  const found = lines.flatMap((l) =>
    findPrivate(l.text, names).map((hit) => {
      const named = l.line === 0 && hit.rule === "private name" && !open;
      const place = named
        ? "a file or commit message"
        : l.line
          ? `${l.file}:${l.line}`
          : l.file;
      return `  ${place}  ${hit.rule}${open ? `: ${hit.text}` : ""}`;
    }),
  );
  if (found.length === 0) return 0;
  console.error(
    "This repository is public, and these look like private details:\n",
  );
  for (const line of [...new Set(found)].slice(0, 40)) console.error(line);
  if (found.length > 40) console.error(`  and ${found.length - 40} more`);
  console.error(
    "\nUse made-up ones instead, such as /Users/jordan, 100.64.10.20 or server.example.com." +
      "\nIf a home folder is made up already, add its name to MADE_UP in scripts/check-private.ts.",
  );
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
