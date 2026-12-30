/** Minimal transcript-independent input accepted by the tool nicifiers. */
export interface VisualToolBlock {
  type: string;
  text?: string;
  streaming?: boolean;
  toolUseId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolInvocations?: readonly {
    toolName: string;
    toolInput: unknown;
    observedFileEdits?: readonly VisualFileEdit[];
  }[];
  observedFileEdits?: readonly VisualFileEdit[];
  approvalPolicy?: string;
  approvalDecision?: string;
  sandboxPolicy?: string;
}

export interface VisualMediaBlock extends VisualToolBlock {
  type: "media";
  mediaKind: "image" | "file" | "artifact";
  path?: string;
  url?: string;
  title?: string;
  alt?: string;
  mimeType?: string;
}

export interface VisualFileEdit {
  path: string;
  action: "added" | "edited" | "written" | "deleted";
  additions?: number;
  deletions?: number;
  raw?: string;
  /** Captured write content when only a portion of the resulting file is known. */
  preview?: string;
  previewTitle?: string;
  /** Literal boundaries of a section replacement, for correlation with captured reads. */
  replacement?: { startAnchor: string; endAnchor: string };
  /** chars/4 estimate of literal content written by this edit payload. */
  writtenTokenCountEstimate?: number;
}

export interface VisualFileEditSummary {
  title: string;
  files: VisualFileEdit[];
}

export interface VisualTokenUsage {
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  cacheWriteInput1h?: number;
  output: number;
  reasoningOutput: number;
  total: number;
}

export interface VisualToolEnvAssignment {
  name: string;
  value: string;
  unset?: boolean;
}

export type VisualCommandSummary =
  | { kind: "read"; targets: string[]; firstBytes?: number }
  | { kind: "directory"; targets: string[] }
  | { kind: "logs"; targets: string[]; tailLines?: number; columnLimit?: number }
  | { kind: "search"; pattern: string; paths: string[]; source?: string }
  | { kind: "find"; root: string; patterns: string[] }
  | { kind: "batch-files"; tool: string; targets: string[] }
  | {
      kind: "count";
      metric: "lines" | "bytes" | "words" | "chars" | "items";
      targets: string[];
    }
  | { kind: "size"; targets: string[] }
  | { kind: "json-query"; filter: string; targets: string[]; source?: string }
  | {
      kind: "text-process";
      tool: "awk";
      expression: string;
      targets: string[];
      source?: string;
    }
  | { kind: "script-file"; language: string; script: string; args: string[] }
  | { kind: "process-check"; pattern?: string; pids?: string[] }
  | { kind: "container-check"; pattern?: string }
  | {
      kind: "git";
      action:
        | "status"
        | "remote"
        | "diff"
        | "diff-stat"
        | "diff-check"
        | "show"
        | "show-file"
        | "show-file-search"
        | "ls-files"
        | "log"
        | "branch"
        | "rev-parse"
        | "rev-list-count"
        | "check-ignore"
        | "add"
        | "commit"
        | "clone"
        | "restore"
        | "checkout"
        | "switch"
        | "stash"
        | "worktree"
        | "fetch"
        | "pull"
        | "push"
        | "merge"
        | "rebase"
        | "tag"
        | "config"
        | "submodule"
        | "lfs"
        | "symbolic-ref"
        | "cherry-pick"
        | "ls-tree"
        | "for-each-ref"
        | "ls-remote"
        | "grep";
      targets: string[];
      revisions?: string[];
      rev?: string;
      pattern?: string;
      staged?: boolean;
    }
  | {
      kind: "test";
      runner:
        | "Bun"
        | "Vitest"
        | "npm"
        | "pnpm"
        | "yarn"
        | "Node"
        | "Pytest"
        | "Playwright"
        | "Shell"
        | "TypeScript"
        | "Svelte";
      targets: string[];
      check?: boolean;
    }
  | { kind: "process-end"; pids: string[] }
  | { kind: "system-info"; action: "host" | "kernel" | "gpu" }
  | { kind: "umask"; mask?: string }
  | {
      kind: "system-probe";
      action:
        | "disk-space"
        | "file-metadata"
        | "file-type"
        | "resolve-link"
        | "find-command"
        | "checksum";
      targets: string[];
    }
  | { kind: "drive-check" }
  | {
      kind: "wsl";
      action: "list" | "install" | "import";
      distribution?: string;
      installLocation?: string;
      archive?: string;
    }
  | { kind: "port-check"; ports: string[] }
  | {
      kind: "ssh-tunnel";
      local: string;
      remote: string;
      count?: number;
      host?: string;
    }
  | {
      kind: "package";
      manager: "npm" | "npx";
      action: "version" | "inspect" | "install" | "run";
      targets: string[];
    }
  | {
      kind: "runtime";
      runtime: "Node" | "Python";
      action: "version" | "module" | "eval" | "check" | "help";
      targets: string[];
    }
  | {
      kind: "docker";
      action: string;
      targets: string[];
      composeFile?: string;
    }
  | { kind: "cargo"; action: string; targets: string[] }
  | {
      kind: "remote-transfer";
      action: "upload" | "download";
      host: string;
      local: string;
      remotePath: string;
    }
  | { kind: "screen-sessions" }
  | { kind: "session-manager"; tool: "tmux"; action: "list" }
  | { kind: "listener-check"; terms: string[] }
  | { kind: "wait"; seconds: string }
  | {
      kind: "wait-url";
      url: string;
      attempts?: number;
      intervalSeconds?: number;
    }
  | {
      kind: "database";
      engine: "PostgreSQL" | "MySQL" | "MariaDB" | "SQLite";
      database?: string;
      query?: string;
    }
  | {
      kind: "browser";
      action:
        | "open"
        | "close"
        | "snapshot"
        | "screenshot"
        | "click"
        | "upload"
        | "download"
        | "fill"
        | "press"
        | "wait"
        | "get"
        | "scroll"
        | "console"
        | "network"
        | "pages"
        | "reload"
        | "emulate"
        | "mouse"
        | "script"
        | "tabs"
        | "sessions"
        | "errors"
        | "doctor"
        | "install"
        | "help"
        | "hover"
        | "find"
        | "init-script"
        | "record"
        | "trace"
        | "profile";
      target?: string;
      targetLabel?: string;
      detail?: string;
    }
  | { kind: "fetch"; url: string; output?: string }
  | { kind: "image-transform"; input: string; output: string }
  | {
      kind: "cmake";
      action: "configure" | "build";
      source?: string;
      build?: string;
      generator?: string;
    }
  | {
      kind: "filesystem";
      action: "create" | "delete" | "copy" | "move";
      targetKind: "file" | "folder" | "path";
      targets: string[];
    }
  | {
      kind: "workflow";
      tool: "GitHub" | "Google Cloud" | "Tailscale";
      action: string;
      targets: string[];
    };
