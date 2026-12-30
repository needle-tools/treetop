import type {
  VisualWorkArtifact,
  VisualWorkArtifactChange,
} from "./last-user-message";

export interface SparseArtifactTreeRow {
  id: string;
  label: string;
  path: string;
  hrefPath: string;
  depth: number;
  kind: "folder" | "file" | "git" | "other";
  artifacts: VisualWorkArtifact[];
}

export type SparseArtifactFileLifecycle = "added" | "edited" | "deleted";

export type SparseArtifactRowActionSummary =
  | {
      kind: "changed";
      activityLabels: string[];
      additions?: number;
      deletions?: number;
      rangeLabel?: string;
      fallbackLabel: "+" | "-" | "write";
      fileLifecycle?: SparseArtifactFileLifecycle;
      contentTokenCount?: number;
      contentTokenCountEstimated?: boolean;
      contentLineCount?: number;
      contentLineCountEstimated?: boolean;
    }
  | {
      kind: "range";
      activityLabels: string[];
      label: string;
      contentTokenCount?: number;
      contentTokenCountEstimated?: boolean;
      contentLineCount?: number;
      contentLineCountEstimated?: boolean;
    }
  | {
      kind: "action";
      labels: string[];
      contentTokenCount?: number;
      contentTokenCountEstimated?: boolean;
      contentLineCount?: number;
      contentLineCountEstimated?: boolean;
    };

interface MutableTreeNode {
  id: string;
  label: string;
  path: string;
  hrefPath: string;
  kind: "folder" | "file" | "git" | "other";
  artifacts: VisualWorkArtifact[];
  children: MutableTreeNode[];
  childById: Map<string, MutableTreeNode>;
}

export function stripArtifactRange(path: string): string {
  return path.trim().replace(/:\d+(?:-\d+)?$/, "");
}

export function normalizeArtifactPath(path: string | undefined): string {
  if (!path) return "";
  return stripArtifactRange(path).replace(/\\/g, "/").replace(/\/+/g, "/");
}

function normalizedWorktreePath(worktreePath: string | undefined): string {
  return normalizeArtifactPath(worktreePath).replace(/\/$/, "");
}

function isAbsoluteArtifactPath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

function canonicalArtifactPath(
  path: string | undefined,
  worktreePath: string | undefined,
): string {
  const clean = normalizeArtifactPath(path);
  const root = normalizedWorktreePath(worktreePath);
  if (!clean || !root) return clean;
  if (clean === root || clean.startsWith(`${root}/`)) return clean;
  if (isAbsoluteArtifactPath(clean) || clean.startsWith("../")) return clean;
  return normalizeArtifactPath(`${root}/${clean.replace(/^\.\//, "")}`);
}

function displayPathForArtifact(
  path: string,
  worktreePath: string | undefined,
): string {
  const clean = normalizeArtifactPath(path);
  const root = normalizedWorktreePath(worktreePath);
  if (!root) return clean;
  if (clean === root) return ".";
  return clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : clean;
}

function isInsideWorktree(
  path: string,
  worktreePath: string | undefined,
): boolean {
  const clean = normalizeArtifactPath(path);
  const root = normalizedWorktreePath(worktreePath);
  return !!root && (clean === root || clean.startsWith(`${root}/`));
}

function artifactLabel(artifact: VisualWorkArtifact): string {
  return artifact.label || normalizeArtifactPath(artifact.path) || "artifact";
}

function createNode(
  id: string,
  label: string,
  path: string,
  hrefPath: string,
  kind: MutableTreeNode["kind"],
): MutableTreeNode {
  return {
    id,
    label,
    path,
    hrefPath,
    kind,
    artifacts: [],
    children: [],
    childById: new Map(),
  };
}

function upsertChild(
  parent: MutableTreeNode,
  child: Omit<MutableTreeNode, "children" | "childById" | "artifacts">,
): MutableTreeNode {
  const existing = parent.childById.get(child.id);
  if (existing) return existing;
  const node = createNode(
    child.id,
    child.label,
    child.path,
    child.hrefPath,
    child.kind,
  );
  parent.childById.set(node.id, node);
  parent.children.push(node);
  return node;
}

function folderArtifactPaths(paths: Set<string>): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    let separator = path.lastIndexOf("/");
    while (separator > 0) {
      const parent = path.slice(0, separator);
      if (paths.has(parent)) folders.add(parent);
      separator = parent.lastIndexOf("/");
    }
  }
  return folders;
}

function upsertFolderPath(
  root: MutableTreeNode,
  displayParts: readonly string[],
): MutableTreeNode {
  let currentPath = "";
  let parent = root;
  for (const part of displayParts) {
    currentPath = currentPath ? `${currentPath}/${part}` : part;
    parent = upsertChild(parent, {
      id: `folder:${currentPath}`,
      label: part,
      path: currentPath,
      hrefPath: currentPath,
      kind: "folder",
    });
  }
  return parent;
}

function foldedFolder(node: MutableTreeNode): MutableTreeNode {
  let current = node;
  const labels = [current.label];
  while (
    current.kind === "folder" &&
    current.artifacts.length === 0 &&
    current.children.length === 1 &&
    current.children[0]?.kind === "folder" &&
    current.children[0].artifacts.length === 0
  ) {
    current = current.children[0];
    labels.push(current.label);
  }
  if (current === node) return node;
  return {
    id: node.id,
    label: labels.join(" / "),
    path: current.path,
    hrefPath: current.hrefPath,
    kind: "folder",
    artifacts: [],
    children: current.children,
    childById: current.childById,
  };
}

function flattenRows(
  nodes: readonly MutableTreeNode[],
  depth: number,
  rows: SparseArtifactTreeRow[],
): void {
  for (const node of nodes) {
    const folded = node.kind === "folder" ? foldedFolder(node) : node;
    rows.push({
      id: folded.id,
      label: folded.label,
      path: folded.path,
      hrefPath: folded.hrefPath,
      depth,
      kind: folded.kind,
      artifacts: folded.artifacts,
    });
    if (folded.children.length > 0) {
      flattenRows(folded.children, depth + 1, rows);
    }
  }
}

export function sameSparseArtifactInputs(
  previous: readonly VisualWorkArtifact[],
  previousWorktreePath: string | undefined,
  next: readonly VisualWorkArtifact[],
  nextWorktreePath: string | undefined,
): boolean {
  if (previousWorktreePath !== nextWorktreePath || previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

export function buildSparseArtifactRows(
  values: readonly VisualWorkArtifact[],
  worktreePath: string | undefined,
): SparseArtifactTreeRow[] {
  const root = createNode("root", "", "", "", "folder");
  // Normalize and walk the tree once per distinct spelling. Append events
  // in input order even when several paths resolve to the same display row.
  const paths = new Map<string, { canonical: string; row?: MutableTreeNode }>();
  const canonicalPaths = new Set<string>();
  for (const { path } of values) {
    if (!path || paths.has(path)) continue;
    const canonical = canonicalArtifactPath(path, worktreePath) || path;
    paths.set(path, { canonical });
    canonicalPaths.add(canonical);
  }

  const folderPaths = folderArtifactPaths(canonicalPaths);
  for (const artifact of values) {
    if (!artifact.path) continue;
    const entry = paths.get(artifact.path)!;
    if (entry.row) {
      entry.row.artifacts.push(artifact);
      continue;
    }
    const { canonical } = entry;
    const displayPath = displayPathForArtifact(canonical, worktreePath);
    const displayParts = displayPath.split("/").filter(Boolean);
    const isFolderArtifact = !!canonical && folderPaths.has(canonical);

    if (isFolderArtifact) {
      const folderRow = upsertFolderPath(root, displayParts);
      entry.row = folderRow;
      folderRow.artifacts.push(artifact);
      continue;
    }

    const parent = upsertFolderPath(root, displayParts.slice(0, -1));

    const fileLabel =
      displayParts[displayParts.length - 1] ?? artifactLabel(artifact);
    const filePath = canonical;
    const hrefPath = isInsideWorktree(filePath, worktreePath)
      ? displayPath
      : filePath;
    const fileRow = upsertChild(parent, {
      id: `file:${filePath}`,
      label: fileLabel,
      path: filePath,
      hrefPath,
      kind: "file",
    });
    entry.row = fileRow;
    fileRow.artifacts.push(artifact);
  }

  for (const artifact of values.filter((value) => !value.path)) {
    const node = upsertChild(root, {
      id: artifact.id,
      label: artifactLabel(artifact),
      path: artifact.label,
      hrefPath: ["git", "symbolic", "remote"].includes(artifact.kind) ? "" : artifact.label,
      kind: artifact.kind === "git" ? "git" : "other",
    });
    node.artifacts.push(artifact);
  }

  const rows: SparseArtifactTreeRow[] = [];
  flattenRows(root.children, 0, rows);
  return rows;
}

function actionLabel(
  change: VisualWorkArtifact | VisualWorkArtifactChange,
): string {
  if (change.action === "changed") return "write";
  if (change.action === "produced") return "created";
  if (change.action === "referenced") return "referenced";
  if (/^search(?:\s|$)/i.test(change.previewTitle ?? change.title ?? "")) {
    return "search";
  }
  return "read";
}

export function visualWorkArtifactChanges(
  artifact: VisualWorkArtifact,
): VisualWorkArtifactChange[] {
  return artifact.changes && artifact.changes.length > 0
    ? artifact.changes
    : [
        {
          action: artifact.action,
          label: artifact.label,
          path: artifact.path,
          title: artifact.title,
          additions: artifact.additions,
          deletions: artifact.deletions,
          diff: artifact.diff,
          preview: artifact.preview,
          previewTitle: artifact.previewTitle,
          diffKind: artifact.diffKind,
          fileAction: artifact.fileAction,
          contentTokenCount: artifact.contentTokenCount,
          contentTokenCountEstimated: artifact.contentTokenCountEstimated,
          contentLineCount: artifact.contentLineCount,
          contentLineCountEstimated: artifact.contentLineCountEstimated,
        },
      ];
}

const sparseArtifactChangesCache = new WeakMap<
  object,
  VisualWorkArtifactChange[]
>();

export function sparseArtifactRowChanges(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): VisualWorkArtifactChange[] {
  const key = row.artifacts as object;
  const cached = sparseArtifactChangesCache.get(key);
  if (cached) return cached;
  const changes = row.artifacts.flatMap(visualWorkArtifactChanges);
  sparseArtifactChangesCache.set(key, changes);
  return changes;
}

export function sparseArtifactRowHasContent(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): boolean {
  return sparseArtifactRowChanges(row).some(
    (change) => change.diff !== undefined || change.preview !== undefined,
  );
}

export function sparseArtifactRowDiffKind(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): "workdir" | "staged" | "untracked" | undefined {
  for (const artifact of row.artifacts) {
    if (artifact.diffKind) return artifact.diffKind;
    const nested = visualWorkArtifactChanges(artifact).find(
      (change) => change.diffKind,
    )?.diffKind;
    if (nested) return nested;
  }
  return undefined;
}

export function sparseArtifactRowDiffChanges(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): VisualWorkArtifactChange[] {
  return sparseArtifactRowChanges(row).filter(
    (change) => change.diff !== undefined,
  );
}

export function sparseArtifactRowPreviewChanges(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): VisualWorkArtifactChange[] {
  return sparseArtifactRowChanges(row).filter(
    (change) => change.preview !== undefined,
  );
}

function artifactRange(
  artifact: VisualWorkArtifact | VisualWorkArtifactChange,
): string | undefined {
  const value = `${artifact.label} ${artifact.path ?? ""}`;
  const match = value.match(/:(\d+(?:-\d+)?)\b/);
  return match?.[1];
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

export function sparseArtifactRowLifecycle(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): SparseArtifactFileLifecycle | undefined {
  const lifecycles = sparseArtifactRowChanges(row)
    .map((change) => change.fileAction)
    .filter(
      (value): value is SparseArtifactFileLifecycle =>
        value === "added" || value === "edited" || value === "deleted",
    );
  if (lifecycles.includes("added") && !lifecycles.includes("deleted")) {
    return "added";
  }
  if (lifecycles.includes("deleted") && !lifecycles.includes("added")) {
    return "deleted";
  }
  if (lifecycles.includes("edited")) return "edited";
  return lifecycles.at(-1);
}

export function sparseArtifactRowActionSummary(
  row: Pick<SparseArtifactTreeRow, "artifacts">,
): SparseArtifactRowActionSummary {
  const changes = sparseArtifactRowChanges(row);
  const activityLabels = uniqueStrings(changes.map(actionLabel));
  const contentTokenChanges = changes.filter(
    (change) => change.contentTokenCount !== undefined,
  );
  const contentTokenCount = contentTokenChanges.length
    ? contentTokenChanges.reduce(
        (sum, change) => sum + (change.contentTokenCount ?? 0),
        0,
      )
    : undefined;
  const contentTokenCountEstimated = contentTokenChanges.some(
    (change) => change.contentTokenCountEstimated === true,
  );
  const contentLineChanges = changes.filter(
    (change) => change.contentLineCount !== undefined,
  );
  const contentLineCount = contentLineChanges.length
    ? contentLineChanges.reduce(
        (sum, change) => sum + (change.contentLineCount ?? 0),
        0,
      )
    : undefined;
  const contentLineCountEstimated = contentLineChanges.some(
    (change) => change.contentLineCountEstimated === true,
  ) || undefined;
  const ranges = uniqueStrings(changes.map(artifactRange));
  const rangeLabel =
    ranges.length === 0
      ? undefined
      : ranges.length === 1
        ? ranges[0]!
        : `${ranges.length} ranges`;
  const changed = changes.filter((change) => change.action === "changed");
  if (changed.length > 0) {
    const additions = changed.reduce(
      (sum, change) => sum + (change.additions ?? 0),
      0,
    );
    const deletions = changed.reduce(
      (sum, change) => sum + (change.deletions ?? 0),
      0,
    );
    const fileLifecycle = sparseArtifactRowLifecycle(row);
    return {
      kind: "changed",
      activityLabels,
      additions: changed.some((change) => change.additions !== undefined)
        ? additions
        : undefined,
      deletions: changed.some((change) => change.deletions !== undefined)
        ? deletions
        : undefined,
      rangeLabel,
      fallbackLabel:
        fileLifecycle === "added"
          ? "+"
          : fileLifecycle === "deleted"
            ? "-"
            : "write",
      fileLifecycle,
      contentTokenCount,
      contentTokenCountEstimated,
      contentLineCount,
      contentLineCountEstimated,
    };
  }
  if (rangeLabel) {
    return {
      kind: "range",
      activityLabels,
      label: rangeLabel,
      contentTokenCount,
      contentTokenCountEstimated,
      contentLineCount,
      contentLineCountEstimated,
    };
  }
  return {
    kind: "action",
    labels: uniqueStrings(changes.map(actionLabel)),
    contentTokenCount,
    contentTokenCountEstimated,
    contentLineCount,
    contentLineCountEstimated,
  };
}
