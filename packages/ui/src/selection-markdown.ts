import { writeClipboard } from "./clipboard-write";
import { apiUrl } from "./api";
import { linkDestinationForElement, openFileInEditor, openLinkDestination, openUrl } from "./open-url";
import { pushToast } from "./toast-bus";
import {
  appendInlineAttachmentRef,
  makeImageAttachmentRef,
} from "./note-inline-attachments";

export const MARKDOWN_SOURCE_ATTR = "data-supergit-markdown-source";
const IMAGE_PATH_ATTR = "data-supergit-image-path";
export const CREATE_NOTE_EVENT = "supergit:create-note-from-selection";

export interface MarkdownSourceSegment {
  markdown: string;
  visibleText: string;
}

export interface MarkdownSelection {
  markdown: string;
  fromMarkdownSource: boolean;
  imagePaths?: string[];
}

function cleanSelectionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function markdownFromSelectedSources(
  selectedText: string,
  sources: readonly MarkdownSourceSegment[],
): MarkdownSelection | null {
  const selected = cleanSelectionText(selectedText);
  if (!selected) return null;
  const completeSources = sources.filter((source) => {
    const visible = cleanSelectionText(source.visibleText);
    return visible && selected.includes(visible);
  });
  if (completeSources.length === 0) {
    return { markdown: selectedText, fromMarkdownSource: false };
  }
  if (completeSources.length !== sources.length) {
    return { markdown: selectedText, fromMarkdownSource: false };
  }
  return {
    markdown: completeSources
      .map((source) => source.markdown.trim())
      .join("\n\n"),
    fromMarkdownSource: true,
  };
}

export function noteBodyFromSelection(selection: MarkdownSelection): string {
  let body = selection.markdown.trim();
  for (const path of selection.imagePaths ?? []) {
    body = appendInlineAttachmentRef(
      body,
      makeImageAttachmentRef({ path, filename: path.split(/[\\/]/).pop() }),
    );
  }
  return body;
}

export interface MarkdownClipboardData {
  setData(type: string, data: string): void;
}

export function writeMarkdownSelectionToClipboardData(
  clipboardData: MarkdownClipboardData,
  selection: MarkdownSelection,
): string {
  const body = noteBodyFromSelection(selection);
  clipboardData.setData("text/plain", body);
  clipboardData.setData("text/markdown", body);
  return body;
}

function elementsIntersectingRange<T extends HTMLElement>(
  owner: Document,
  selector: string,
  range: Range,
): T[] {
  return Array.from(owner.querySelectorAll<T>(selector)).filter((node) => {
    try {
      return range.intersectsNode(node);
    } catch {
      return false;
    }
  });
}

function imagePathFromUrl(src: string | null | undefined): string | null {
  if (!src) return null;
  try {
    const url = new URL(src, location.href);
    const path = url.searchParams.get("path");
    if (path && url.pathname.endsWith("/api/image")) return path;
  } catch {
    return null;
  }
  return null;
}

function selectedImagePaths(owner: Document, range: Range): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const node of elementsIntersectingRange<HTMLElement>(
    owner,
    `[${IMAGE_PATH_ATTR}], img`,
    range,
  )) {
    const attr = node.getAttribute(IMAGE_PATH_ATTR);
    const img =
      node instanceof HTMLImageElement ? node : node.querySelector("img");
    const path = attr || imagePathFromUrl(img?.getAttribute("src") || img?.src);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function selectedMarkdown(
  selection: Selection | null,
): MarkdownSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0)
    return null;
  const selectedText = selection.toString();
  const range = selection.getRangeAt(0);
  const owner = range.commonAncestorContainer.ownerDocument ?? document;
  const sourceNodes = elementsIntersectingRange<HTMLElement>(
    owner,
    `[${MARKDOWN_SOURCE_ATTR}]`,
    range,
  );
  const imagePaths = selectedImagePaths(owner, range);
  if (sourceNodes.length === 0 && imagePaths.length === 0) return null;
  const markdown = markdownFromSelectedSources(
    selectedText,
    sourceNodes.map((node) => ({
      markdown: node.getAttribute(MARKDOWN_SOURCE_ATTR) ?? "",
      visibleText: node.innerText || node.textContent || "",
    })),
  );
  if (markdown) return { ...markdown, imagePaths };
  return imagePaths.length > 0
    ? { markdown: "", fromMarkdownSource: true, imagePaths }
    : null;
}

function syncCopy(text: string): boolean {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    textarea.remove();
  }
  return ok;
}

function copyText(text: string): void {
  writeClipboard(text, {
    syncCopy,
    asyncWrite: navigator.clipboard?.writeText
      ? (value) => navigator.clipboard.writeText(value)
      : null,
    warn: (message) => console.warn(message),
  });
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : null;
  return !!element?.closest("input, textarea, [contenteditable='true']");
}

export function platformFileManagerName(): string {
  if (/Mac|iPhone|iPad/.test(navigator.userAgent)) return "Finder";
  if (/Win/.test(navigator.userAgent)) return "Explorer";
  return "Files";
}

export function fileManagerOpenLabel(fileManagerName: string): string {
  return `Open in ${fileManagerName}`;
}

export interface MenuItem {
  label: string;
  action: () => void;
}

export interface ContextMenuTargets {
  markdownSelection: boolean;
  noteAnchor: boolean;
  filePath: boolean;
  link?: boolean;
  fileManagerName: string;
}

export interface ContextMenuActions {
  copyMarkdown?: () => void;
  moveToNote?: () => void;
  openFile?: () => void;
  openInFileManager?: () => void;
  openLink?: () => void;
  copyLink?: () => void;
}

export function buildContextMenuItemsForTargets(
  target: ContextMenuTargets,
  actions: ContextMenuActions,
): MenuItem[] {
  const items: MenuItem[] = [];
  if (target.markdownSelection) {
    if (actions.copyMarkdown) {
      items.push({ label: "Copy Markdown", action: actions.copyMarkdown });
    }
    if (target.noteAnchor && actions.moveToNote) {
      items.push({ label: "Move to note", action: actions.moveToNote });
    }
  }
  if (target.link) {
    if (actions.openLink)
      items.push({ label: "Open Link", action: actions.openLink });
    if (actions.copyLink)
      items.push({ label: "Copy Link", action: actions.copyLink });
  }
  if (target.filePath) {
    if (!target.link && actions.openFile)
      items.push({ label: "Open", action: actions.openFile });
    if (actions.openInFileManager) {
      items.push({
        label: fileManagerOpenLabel(target.fileManagerName),
        action: actions.openInFileManager,
      });
    }
  }
  return items;
}

function closestElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

function contextNoteAnchor(
  event: MouseEvent,
  selection: Selection | null,
): string | null {
  const target = closestElement(event.target);
  const targetRow = target?.closest<HTMLElement>("[data-wt-row]");
  const targetRowPath = targetRow?.dataset.wtRow;
  if (targetRowPath && !targetRowPath.includes("|none")) {
    return `worktree:${targetRowPath}`;
  }

  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const common =
    range?.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range?.commonAncestorContainer.parentElement;
  const row = common?.closest<HTMLElement>("[data-wt-row]");
  const rowPath = row?.dataset.wtRow;
  if (rowPath && !rowPath.includes("|none")) return `worktree:${rowPath}`;

  const session = (target ?? common)?.closest<HTMLElement>(
    "[data-supergit-session-cwd]",
  );
  const cwd = session?.dataset.supergitSessionCwd;
  return cwd && cwd.startsWith("/") ? `worktree:${cwd}` : null;
}

async function postJson(
  path: string,
  body: unknown,
  daemonId?: string,
): Promise<void> {
  const res = await fetch(apiUrl(path, daemonId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
}

function revealFile(path: string, daemonId?: string): void {
  void postJson("/api/open", { path, app: "files" }, daemonId).catch((error) => {
    pushToast({
      kind: "error",
      title: "Could not open in file manager",
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

async function editorsForLocation(
  daemonId?: string,
): Promise<{ name: string; cmd: string }[]> {
  const response = await fetch(apiUrl("/api/editors", daemonId));
  if (!response.ok) return [];
  const editors: unknown = await response.json();
  if (!Array.isArray(editors)) return [];
  return editors.filter(
    (editor) =>
      editor?.supportsLocation === true &&
      typeof editor.name === "string" &&
      typeof editor.cmd === "string",
  );
}

export interface CreateNoteFromSelectionDetail {
  body: string;
  anchor: string;
  originRect: DOMRect;
}

export type CreateNoteFromSelectionEvent =
  CustomEvent<CreateNoteFromSelectionDetail>;

declare global {
  interface WindowEventMap {
    [CREATE_NOTE_EVENT]: CreateNoteFromSelectionEvent;
  }
}

function moveSelectionToNote(
  event: MouseEvent,
  selection: MarkdownSelection,
  anchor: string,
): void {
  window.dispatchEvent(
    new CustomEvent<CreateNoteFromSelectionDetail>(CREATE_NOTE_EVENT, {
      detail: {
        body: noteBodyFromSelection(selection),
        anchor,
        originRect: new DOMRect(event.clientX, event.clientY, 1, 1),
      },
    }),
  );
}

export function installMarkdownSelectionContextMenu(): () => void {
  let menu: HTMLDivElement | null = null;
  let activeSelection: MarkdownSelection | null = null;
  let activeContextEvent: MouseEvent | null = null;
  let returnFocus: HTMLElement | null = null;

  const close = (restoreFocus = false) => {
    const shouldRestore =
      restoreFocus &&
      (document.activeElement === document.body ||
        menu?.contains(document.activeElement));
    const focusTarget = returnFocus;
    menu?.remove();
    menu = null;
    activeSelection = null;
    activeContextEvent = null;
    returnFocus = null;
    if (shouldRestore && focusTarget?.isConnected)
      focusTarget.focus({ preventScroll: true });
  };

  const appendItem = (container: HTMLDivElement, item: MenuItem) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.tabIndex = -1;
    button.textContent = item.label;
    button.addEventListener("click", () => {
      item.action();
      close(true);
    });
    container.appendChild(button);
  };

  const positionMenu = (container: HTMLDivElement, event: MouseEvent) => {
    const bounds = container.getBoundingClientRect();
    container.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - bounds.width - 8))}px`;
    container.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - bounds.height - 8))}px`;
  };

  const show = (
    event: MouseEvent,
    items: MenuItem[],
    selection?: MarkdownSelection,
  ) => {
    close();
    returnFocus =
      closestElement(event.target)?.closest<HTMLElement>(
        "a, button, [tabindex]",
      ) ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    activeSelection = selection ?? null;
    activeContextEvent = event;
    menu = document.createElement("div");
    menu.className = "selection-context-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Actions");
    menu.style.left = `${event.clientX}px`;
    menu.style.top = `${event.clientY}px`;
    for (const item of items) appendItem(menu, item);
    document.body.appendChild(menu);
    positionMenu(menu, event);
    menu.querySelector("button")?.focus({ preventScroll: true });
    return menu;
  };

  const onContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented || isEditableTarget(event.target)) return;
    const selection = selectedMarkdown(document.getSelection());
    // Retain native image-specific actions when there is no Markdown selection.
    if (!selection && closestElement(event.target)?.closest("img")) return;
    const link = linkDestinationForElement(
      closestElement(event.target),
      location.href,
    );
    const file = link?.kind === "file" ? link : null;
    if (!selection && !link) return;
    const noteAnchor = selection
      ? contextNoteAnchor(event, document.getSelection())
      : null;
    const items = buildContextMenuItemsForTargets(
      {
        markdownSelection: !!selection,
        noteAnchor: !!noteAnchor,
        filePath: !!file,
        link: !!link,
        fileManagerName: file?.daemonId
          ? "File Manager"
          : platformFileManagerName(),
      },
      {
        copyMarkdown: () => {
          if (activeSelection) copyText(noteBodyFromSelection(activeSelection));
        },
        moveToNote: () => {
          if (activeSelection && activeContextEvent && noteAnchor) {
            moveSelectionToNote(activeContextEvent, activeSelection, noteAnchor);
          }
        },
        openFile: file ? () => openUrl(file.path, file.daemonId) : undefined,
        openLink: link
          ? () => {
              if (
                link.kind === "action" ||
                link.element.getAttribute("href")?.startsWith("#")
              )
                link.element.click();
              else openLinkDestination(link);
            }
          : undefined,
        copyLink: link ? () => copyText(link.target) : undefined,
        openInFileManager: file
          ? () => revealFile(file.path, file.daemonId)
          : undefined,
      },
    );
    if (items.length === 0) return;
    event.preventDefault();
    const currentMenu = show(event, items, selection ?? undefined);
    if (file?.position) {
      void editorsForLocation(file.daemonId)
        .then((editors) => {
          if (menu !== currentMenu || editors.length === 0) return;
          // A slow peer must not move existing actions under the pointer.
          const { left, top } = currentMenu.getBoundingClientRect();
          currentMenu.style.maxWidth = `${window.innerWidth - left - 8}px`;
          currentMenu.style.maxHeight = `${window.innerHeight - top - 8}px`;
          for (const editor of editors) {
            appendItem(currentMenu, {
              label: `Open in ${editor.name}`,
              action: () => {
                void openFileInEditor(file, editor.cmd).catch((error) => {
                  pushToast({
                    kind: "error",
                    title: `Could not open in ${editor.name}`,
                    message:
                      error instanceof Error ? error.message : String(error),
                  });
                });
              },
            });
          }
        })
        .catch((error) =>
          console.warn("Could not load editors for this file location", error),
        );
    }
  };
  const onCopy = (event: ClipboardEvent) => {
    if (event.defaultPrevented || isEditableTarget(event.target)) return;
    const selection = selectedMarkdown(document.getSelection());
    if (!selection) return;
    if (event.clipboardData) {
      writeMarkdownSelectionToClipboardData(event.clipboardData, selection);
    } else {
      copyText(noteBodyFromSelection(selection));
    }
    event.preventDefault();
    close();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (menu?.contains(event.target as Node | null)) return;
    close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!menu) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!menu.contains(document.activeElement)) return;
    if (event.key === "Tab") {
      close(true);
      return;
    }
    const buttons = Array.from(menu.querySelectorAll("button"));
    const current = buttons.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const next =
      event.key === "ArrowDown"
        ? (current + 1) % buttons.length
        : event.key === "ArrowUp"
          ? (current - 1 + buttons.length) % buttons.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    const button = buttons[next]!;
    button.focus({ preventScroll: true });
    // Reveal keyboard focus inside the menu without scrolling the transcript.
    if (button.offsetTop < menu.scrollTop) menu.scrollTop = button.offsetTop;
    else if (
      button.offsetTop + button.offsetHeight >
      menu.scrollTop + menu.clientHeight
    )
      menu.scrollTop =
        button.offsetTop + button.offsetHeight - menu.clientHeight;
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && menu?.contains(event.target)) return;
    close();
  };
  const onDismiss = () => close();

  document.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("copy", onCopy);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onDismiss);

  return () => {
    close();
    document.removeEventListener("contextmenu", onContextMenu);
    document.removeEventListener("copy", onCopy);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onDismiss);
  };
}
