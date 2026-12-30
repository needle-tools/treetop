import { describe, expect, test } from "bun:test";
import {
  buildSparseArtifactRows,
  sameSparseArtifactInputs,
  sparseArtifactRowActionSummary,
  sparseArtifactRowChanges,
  sparseArtifactRowLifecycle,
  sparseArtifactRowDiffKind,
  sparseArtifactRowPreviewChanges,
} from "../src/sparse-artifact-tree";
import type { VisualWorkArtifact } from "../src/last-user-message";

function artifact(
  path: string,
  overrides: Partial<VisualWorkArtifact> = {},
): VisualWorkArtifact {
  return {
    id: path,
    kind: "file",
    action: "used",
    path,
    label: path.split("/").at(-1) ?? path,
    ...overrides,
  };
}

describe("buildSparseArtifactRows", () => {
  test("keeps Git refs as single non-file rows alongside the filesystem tree", () => {
    const rows = buildSparseArtifactRows([
      artifact("/repo/src/app.ts"),
      { id: "fetch-ref", kind: "git", action: "referenced", label: "materialx/volumes → needle/materialx/volumes", title: "fetch refs/heads/materialx/volumes:refs/remotes/needle/materialx/volumes" },
    ], "/repo");
    expect(rows.filter((row) => row.kind === "file")).toHaveLength(1);
    expect(rows.find((row) => row.kind === "git")).toMatchObject({ label: "materialx/volumes → needle/materialx/volumes", depth: 0, hrefPath: "" });
    expect(rows.some((row) => row.kind === "folder" && row.label.includes("refs"))).toBe(false);
  });

  test("retains a git diff fallback carried by a nested change", () => {
    const row = buildSparseArtifactRows(
      [
        artifact("/repo/src/app.ts", {
          action: "changed",
          changes: [
            {
              action: "changed",
              label: "app.ts",
              path: "/repo/src/app.ts",
              diffKind: "workdir",
              fileAction: "edited",
            },
          ],
        }),
      ],
      "/repo",
    ).find((entry) => entry.kind === "file")!;

    expect(sparseArtifactRowDiffKind(row)).toBe("workdir");
  });
  test("reuses rows from immutable artifact identities without reading payload text", () => {
    const first = artifact("/repo/src/app.ts", { preview: "x".repeat(50_000) });
    expect(sameSparseArtifactInputs([first], "/repo", [first], "/repo")).toBe(true);
    expect(sameSparseArtifactInputs([first], "/repo", [{ ...first }], "/repo")).toBe(false);
    expect(sameSparseArtifactInputs([first], "/repo", [first], "/other")).toBe(false);
  });

  test("reuses expanded row changes across summary and tooltip consumers", () => {
    const row = buildSparseArtifactRows(
      [artifact("/repo/src/app.ts", { preview: "source" })],
      "/repo",
    ).find((entry) => entry.kind === "file")!;
    expect(sparseArtifactRowChanges(row)).toBe(sparseArtifactRowChanges(row));
  });

  test("scales with unique paths instead of repeated event count", () => {
    const repeated = Array.from({ length: 5_000 }, (_, index) =>
      artifact("/repo/src/app.ts", { id: `read-${index}` }),
    );
    const startedAt = performance.now();
    const rows = buildSparseArtifactRows(repeated, "/repo");
    const elapsedMs = performance.now() - startedAt;

    expect(rows.filter((row) => row.kind === "file")).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(200);
    const file = rows.find(row => row.kind === "file")!;
    expect(file.artifacts).toHaveLength(repeated.length);
    expect(file.artifacts.at(-1)).toBe(repeated.at(-1));
  });

  test("interleaved aliases retain chronological events on both folder and file rows", () => {
    const values = ["src", "src/app.ts:2", "/repo/src/app.ts", "/repo/src", "src/app.ts:2"].map(
      (path, i) => artifact(path, { id: String(i) }),
    );
    const rows = buildSparseArtifactRows(values, "/repo");
    expect(rows.map(row => [row.kind, row.artifacts.map(value => value.id)])).toEqual([
      ["folder", ["0", "3"]],
      ["file", ["1", "2", "4"]],
    ]);
  });

  test("shared display folders retain events from absolute and worktree paths", () => {
    const values = ["/repo/src", "/src", "src", "/repo/src/app.ts", "/src/lib.ts"].map(
      (path, i) => artifact(path, { id: String(i) }),
    );
    const rows = buildSparseArtifactRows(values, "/repo");
    expect(rows.filter(row => row.kind === "folder").flatMap(row => row.artifacts.map(value => value.id)))
      .toEqual(["0", "1", "2"]);
  });

  test("folds single-child folder chains in sparse artifact trees", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/crates/trellis-runtime/src/gpu.rs"),
        artifact("/repo/crates/trellis-runtime/src/pipeline.rs"),
        artifact("/repo/crates/trellis-runtime/src/kernels/linear_dispatch.rs"),
        artifact("/repo/crates/trellis-runtime/src/kernels/attention.rs"),
      ],
      "/repo",
    );

    expect(
      rows.map((row) => ({
        label: row.label,
        depth: row.depth,
        kind: row.kind,
      })),
    ).toEqual([
      { label: "crates / trellis-runtime / src", depth: 0, kind: "folder" },
      { label: "gpu.rs", depth: 1, kind: "file" },
      { label: "pipeline.rs", depth: 1, kind: "file" },
      { label: "kernels", depth: 1, kind: "folder" },
      { label: "linear_dispatch.rs", depth: 2, kind: "file" },
      { label: "attention.rs", depth: 2, kind: "file" },
    ]);
  });

  test("keeps branch folders visible once they have multiple children", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/packages/ui/src/App.svelte"),
        artifact("/repo/packages/daemon/src/server.ts"),
      ],
      "/repo",
    );

    expect(
      rows.map((row) => ({
        label: row.label,
        depth: row.depth,
        kind: row.kind,
      })),
    ).toEqual([
      { label: "packages", depth: 0, kind: "folder" },
      { label: "ui / src", depth: 1, kind: "folder" },
      { label: "App.svelte", depth: 2, kind: "file" },
      { label: "daemon / src", depth: 1, kind: "folder" },
      { label: "server.ts", depth: 2, kind: "file" },
    ]);
  });

  test("coalesces absolute and relative artifacts for the same worktree file", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/lib/Workbench.svelte:1-100", {
          label: "Workbench.svelte:1-100",
        }),
        artifact("lib/Workbench.svelte", {
          action: "changed",
          additions: 2,
          deletions: 3,
        }),
      ],
      "/repo",
    );

    const files = rows.filter((row) => row.kind === "file");
    expect(files).toHaveLength(1);
    expect(files[0]?.label).toBe("Workbench.svelte");
    expect(files[0]?.path).toBe("/repo/lib/Workbench.svelte");
    expect(files[0]?.hrefPath).toBe("lib/Workbench.svelte");
    expect(files[0]?.artifacts.map((item) => item.action)).toEqual([
      "used",
      "changed",
    ]);
  });

  test("keeps multiple read ranges on one artifact row", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/scripts/optimize-asset.mjs:1-80", {
          label: "optimize-asset.mjs:1-80",
        }),
        artifact("/repo/scripts/optimize-asset.mjs:360-445", {
          label: "optimize-asset.mjs:360-445",
        }),
      ],
      "/repo",
    );

    const files = rows.filter((row) => row.kind === "file");
    expect(files).toHaveLength(1);
    expect(files[0]?.label).toBe("optimize-asset.mjs");
    expect(files[0]?.artifacts).toHaveLength(2);
  });

  test("keeps a read parent folder visible instead of folding it into its child", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/Users/jordan/Downloads"),
        artifact("/Users/jordan/Downloads/videos_cloud/nefertiti-vid.otiod"),
      ],
      undefined,
    );

    expect(
      rows.map((row) => ({
        label: row.label,
        depth: row.depth,
        kind: row.kind,
        artifacts: row.artifacts.length,
      })),
    ).toEqual([
      { label: "Users / jordan", depth: 0, kind: "folder", artifacts: 0 },
      { label: "Downloads", depth: 1, kind: "folder", artifacts: 1 },
      { label: "videos_cloud", depth: 2, kind: "folder", artifacts: 0 },
      { label: "nefertiti-vid.otiod", depth: 3, kind: "file", artifacts: 1 },
    ]);
  });

  test("keeps read output available on file and directory rows", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src", {
          previewTitle: "Read directory src",
          preview: "app.ts\nindex.ts",
        }),
        artifact("/repo/src/app.ts:1-2", {
          previewTitle: "Read app.ts:1-2",
          preview: "export const app = true;",
        }),
      ],
      "/repo",
    );

    expect(
      rows
        .filter((row) => row.artifacts.length > 0)
        .map((row) => sparseArtifactRowPreviewChanges(row)),
    ).toEqual([
      [
        expect.objectContaining({
          previewTitle: "Read directory src",
          preview: "app.ts\nindex.ts",
        }),
      ],
      [
        expect.objectContaining({
          previewTitle: "Read app.ts:1-2",
          preview: "export const app = true;",
        }),
      ],
    ]);
  });

  test("sums attributable content tokens and preserves whether they are estimated", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src/app.ts:1-20", {
          contentLineCount: 20,
          contentTokenCount: 120,
          contentTokenCountEstimated: false,
        }),
        artifact("/repo/src/app.ts:40-60", {
          contentLineCount: 21,
          contentTokenCount: 35,
          contentTokenCountEstimated: true,
        }),
      ],
      "/repo",
    );

    const file = rows.find((row) => row.kind === "file");
    expect(file).toBeDefined();
    expect(sparseArtifactRowActionSummary(file!)).toEqual({
      kind: "range",
      activityLabels: ["read"],
      label: "2 ranges",
      contentLineCount: 41,
      contentLineCountEstimated: undefined,
      contentTokenCount: 155,
      contentTokenCountEstimated: true,
    });
  });

  test("labels searched file content as search and keeps its measured size", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src/app.ts", {
          previewTitle: 'Search app.ts for "render"',
          preview: "10:render();\n24:render();",
          contentLineCount: 2,
          contentTokenCount: 8,
          contentTokenCountEstimated: true,
        }),
      ],
      "/repo",
    );

    const file = rows.find((row) => row.kind === "file");
    expect(sparseArtifactRowActionSummary(file!)).toEqual({
      kind: "action",
      labels: ["search"],
      contentLineCount: 2,
      contentTokenCount: 8,
      contentTokenCountEstimated: true,
    });
  });

  test("summarizes created files with line counts when the session provided them", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src/new-file.ts", {
          action: "changed",
          additions: 400,
          fileAction: "added",
        }),
      ],
      "/repo",
    );

    const file = rows.find((row) => row.kind === "file");
    expect(file).toBeDefined();
    expect(sparseArtifactRowLifecycle(file!)).toBe("added");
    expect(sparseArtifactRowActionSummary(file!)).toMatchObject({
      kind: "changed",
      additions: 400,
      deletions: undefined,
      fallbackLabel: "+",
      fileLifecycle: "added",
    });
  });

  test("keeps read, reference, and write provenance beside write statistics", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src/app.ts", {
          action: "changed",
          additions: 3,
          deletions: 1,
          changes: [
            { action: "used", label: "app.ts", path: "/repo/src/app.ts", preview: "before", contentLineCount: 1 },
            { action: "referenced", label: "app.ts", path: "/repo/src/app.ts" },
            { action: "changed", label: "app.ts", path: "/repo/src/app.ts", additions: 3, deletions: 1 },
          ],
        }),
      ],
      "/repo",
    );

    expect(sparseArtifactRowActionSummary(rows.find((row) => row.kind === "file")!)).toMatchObject({
      kind: "changed",
      activityLabels: ["read", "referenced", "write"],
      additions: 3,
      deletions: 1,
      contentLineCount: 1,
    });
  });

  test("uses lifecycle symbols for count-less created and deleted files", () => {
    const rows = buildSparseArtifactRows(
      [
        artifact("/repo/src/countless-created.ts", {
          action: "changed",
          fileAction: "added",
        }),
        artifact("/repo/src/countless-deleted.ts", {
          action: "changed",
          fileAction: "deleted",
        }),
      ],
      "/repo",
    );

    const created = rows.find((row) => row.label === "countless-created.ts");
    const deleted = rows.find((row) => row.label === "countless-deleted.ts");
    expect(created).toBeDefined();
    expect(deleted).toBeDefined();
    expect(sparseArtifactRowActionSummary(created!)).toMatchObject({
      kind: "changed",
      additions: undefined,
      deletions: undefined,
      fallbackLabel: "+",
      fileLifecycle: "added",
    });
    expect(sparseArtifactRowActionSummary(deleted!)).toMatchObject({
      kind: "changed",
      additions: undefined,
      deletions: undefined,
      fallbackLabel: "-",
      fileLifecycle: "deleted",
    });
  });
});
