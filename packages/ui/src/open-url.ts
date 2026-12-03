/**
 * Open a URL or file path in the user's default app. Routes through the daemon
 * so it works in both the browser and the native WKWebView app (where
 * window.open doesn't reach the OS browser).
 */
import { apiUrl } from "./api";
import { getSetting } from "./settings-registry";

export const FILE_LINK_EDITOR_SETTING = "fileLinks.editor";

const DEFAULT_BROWSER_PROTOCOLS = new Set([
  "http:",
  "https:",
  "mailto:",
  "file:",
]);

const WINDOW_OPEN_FALLBACK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i;
const FILE_POSITION_SUFFIX = /:([1-9]\d*)(?::([1-9]\d*))?(?:[-–][1-9]\d*(?::[1-9]\d*)?)?$/;
const FILE_POSITION_FRAGMENT = /^#L([1-9]\d*)(?:C([1-9]\d*))?(?:-L?[1-9]\d*(?:C[1-9]\d*)?)?$/i;

interface FilePosition {
  line: number;
  column?: number;
}

interface FileDestination {
  path: string;
  target: string;
  position?: FilePosition;
}

export function shouldOpenHrefOutsideApp(
  href: string | null | undefined,
  currentHref: string,
): boolean {
  if (!href) return false;
  if (href.startsWith("#")) return false;

  let url: URL;
  try {
    url = new URL(href, currentHref);
  } catch {
    return false;
  }

  return DEFAULT_BROWSER_PROTOCOLS.has(url.protocol);
}

export function isLocalFileMarkdownHref(
  href: string | null | undefined,
): boolean {
  if (!href) return false;
  if (href.startsWith("#") || href.startsWith("?")) return false;
  if (href.startsWith("//")) return false;
  if (href.startsWith("file://")) return true;
  if (WINDOWS_ABSOLUTE_PATH.test(href)) return true;
  const scheme = SCHEME_RE.exec(href)?.[0];
  if (scheme) {
    // A bare filename such as package.json:5 is lexically a URL scheme.
    // Restrict this exception to a dotted filename followed by a location.
    return (
      scheme.includes(".") &&
      FILE_POSITION_SUFFIX.exec(href.split(/[?#]/, 1)[0]!)?.index ===
        scheme.length - 1
    );
  }
  return true;
}

export function resolveLocalFileMarkdownHref(
  href: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  return resolveLocalFileMarkdownTarget(href, cwd)?.path ?? null;
}

function resolveLocalFileMarkdownTarget(
  href: string | null | undefined,
  cwd: string | null | undefined,
): FileDestination | null {
  if (!isLocalFileMarkdownHref(href)) return null;
  const value = href!;
  let pathname = value.split(/[?#]/, 1)[0]!;
  const hashIndex = value.indexOf("#");
  let fragment = hashIndex === -1 ? "" : value.slice(hashIndex);

  if (value.startsWith("file://")) {
    try {
      const url = new URL(value);
      pathname = url.pathname;
      fragment = url.hash;
      if (url.hostname && url.hostname !== "localhost") {
        pathname = `\\\\${url.hostname}${pathname}`;
      } else if (/^\/[a-z]:\//i.test(pathname)) {
        pathname = pathname.slice(1);
      }
    } catch {
      return null;
    }
  }

  const suffix = FILE_POSITION_SUFFIX.exec(pathname);
  const reference = FILE_POSITION_FRAGMENT.exec(fragment) ?? suffix;
  const pathPart = decodeUrlPath(
    pathname.slice(0, suffix?.index ?? pathname.length),
  );
  if (!pathPart || pathPart.startsWith("~")) return null;
  const path = normalizeLocalFilePath(pathPart, cwd);
  if (!path) return null;
  const file = fileDestinationAt(path, reference);
  if (file.position || !suffix) return file;
  const literalPath = normalizeLocalFilePath(decodeUrlPath(pathname), cwd)!;
  return { path: literalPath, target: literalPath };
}

function fileDestinationAt(
  path: string,
  reference: RegExpExecArray | null,
): FileDestination {
  if (reference) {
    const line = Number(reference[1]);
    const column = reference[2] ? Number(reference[2]) : undefined;
    if (
      Number.isSafeInteger(line) &&
      (column === undefined || Number.isSafeInteger(column))
    ) {
      return {
        path,
        target: path + reference[0],
        position: column === undefined ? { line } : { line, column },
      };
    }
  }
  return { path, target: path };
}

/** Structured paths are filesystem names, not URL-encoded Markdown hrefs. */
export function resolveLocalFilePath(
  path: string,
  cwd: string | null | undefined,
): string | null {
  if (!path) return null;
  if (path.startsWith("file://"))
    return resolveLocalFileMarkdownHref(path, cwd);
  if (SCHEME_RE.test(path) && !WINDOWS_ABSOLUTE_PATH.test(path)) return null;
  return normalizeLocalFilePath(path, cwd);
}

function normalizeLocalFilePath(
  path: string,
  cwd: string | null | undefined,
): string | null {
  if (WINDOWS_ABSOLUTE_PATH.test(path)) return normalizeWindowsPath(path);
  if (path.startsWith("/")) return normalizePosixPath(path);
  if (cwd && WINDOWS_ABSOLUTE_PATH.test(cwd))
    return normalizeWindowsPath(`${cwd}\\${path}`);
  if (!cwd || !cwd.startsWith("/")) return null;
  return normalizePosixPath(`${cwd}/${path}`);
}

function normalizeWindowsPath(path: string): string {
  const value = path.replace(/\\/g, "/");
  const root = value.match(/^(?:[a-z]:|\/\/[^/]+\/[^/]+)/i)![0];
  return `${root}${normalizePosixPath(value.slice(root.length))}`.replace(
    /\//g,
    "\\",
  );
}

function decodeUrlPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function normalizePosixPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
}

export function shouldUseWindowOpenFallback(target: string): boolean {
  if (!SCHEME_RE.test(target)) return false;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  return WINDOW_OPEN_FALLBACK_PROTOCOLS.has(url.protocol);
}

export function openUrl(
  url: string,
  daemonId?: string,
  position?: FilePosition,
): void {
  fetch(apiUrl("/api/open-default", daemonId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: url, ...position }),
  })
    .then((response) => {
      if (!response.ok)
        throw new Error(`Could not open target: HTTP ${response.status}`);
    })
    .catch(() => {
      if (!shouldUseWindowOpenFallback(url)) return;
      window.open(url, "_blank", "noopener,noreferrer");
    });
}

export type FileLinkDestination = FileDestination & {
  element: HTMLElement;
  kind: "file";
  daemonId?: string;
};

export type LinkDestination =
  | FileLinkDestination
  | {
      element: HTMLElement;
      kind: "link" | "action";
      target: string;
    };

export async function openFileInEditor(
  file: FileLinkDestination,
  editor: string,
): Promise<void> {
  const response = await fetch(apiUrl("/api/open", file.daemonId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: file.path, app: editor, ...file.position }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error ?? `HTTP ${response.status}`);
  }
}

export function openLinkDestination(link: LinkDestination): void {
  if (link.kind !== "file") {
    openUrl(link.target);
    return;
  }
  const editor =
    link.position && !link.daemonId
      ? getSetting(FILE_LINK_EDITOR_SETTING)
      : undefined;
  if (typeof editor === "string" && editor) {
    void openFileInEditor(link, editor).catch((error) => {
      console.warn("Could not open in the preferred file link editor", error);
      openUrl(link.path, link.daemonId, link.position);
    });
  } else {
    openUrl(link.path, link.daemonId, link.position);
  }
}

/** Resolve the same target for hover, navigation and context actions. */
export function linkDestinationForElement(
  element: Element | null,
  currentHref: string,
): LinkDestination | null {
  const link = element?.closest<HTMLElement>(
    "a[href], [data-supergit-file-href], [data-supergit-file-path], [data-supergit-link-target]",
  );
  if (!link) return null;
  const actionTarget = link.getAttribute("data-supergit-link-target");
  if (actionTarget)
    return { element: link, target: actionTarget, kind: "action" };
  const cwd = link.closest<HTMLElement>("[data-supergit-session-cwd]")?.dataset
    .supergitSessionCwd;
  const href = link.getAttribute("href");
  // A leading slash can also be an app image/download URL. Only detected
  // file targets carry this attribute; do not reinterpret ordinary anchors.
  const fileHref = link.getAttribute("data-supergit-file-href");
  const filePath = link.getAttribute("data-supergit-file-path");
  if (filePath || fileHref) {
    const path = filePath && resolveLocalFilePath(filePath, cwd);
    const range = FILE_POSITION_SUFFIX.exec(
      link.getAttribute("data-supergit-file-range") ?? "",
    );
    const file = filePath
      ? path && fileDestinationAt(path, range?.index === 0 ? range : null)
      : resolveLocalFileMarkdownTarget(fileHref, cwd);
    if (file)
      return {
        ...file,
        element: link,
        kind: "file",
        daemonId:
          link.closest<HTMLElement>("[data-supergit-daemon-id]")?.dataset
            .supergitDaemonId || undefined,
      };
    // Without a session directory, retain an anchor's browser destination.
    // Path buttons without an href remain unresolved.
  }
  if (!href) return null;
  try {
    const url = new URL(href, currentHref);
    if (!DEFAULT_BROWSER_PROTOCOLS.has(url.protocol)) return null;
    return { element: link, target: url.href, kind: "link" };
  } catch {
    return null;
  }
}

/** Delegated handlers keep streamed links current without walking the DOM. */
export function installLinkInteractions(): () => void {
  const titles = new WeakMap<
    HTMLElement,
    { original: string; written: string }
  >();
  const destination = (event: Event) =>
    linkDestinationForElement(
      event.target instanceof Element ? event.target : null,
      location.href,
    );
  const showDestination = (event: Event) => {
    const link = destination(event);
    if (!link) return;
    const title = link.element.getAttribute("title") ?? "";
    const previous = titles.get(link.element);
    const inherited = previous?.written === title ? previous.original : title;
    const original = inherited === link.target ? "" : inherited;
    const written = original.includes(link.target)
      ? original
      : [original, link.target].filter(Boolean).join("\n");
    if (title !== written) link.element.setAttribute("title", written);
    titles.set(link.element, { original, written });
  };
  const navigate = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    const link = destination(event);
    // Buttons and detected path spans retain their existing click behavior.
    if (
      !link ||
      !(link.element instanceof HTMLAnchorElement) ||
      link.kind === "action"
    )
      return;
    if (
      link.kind !== "file" &&
      !shouldOpenHrefOutsideApp(
        link.element.getAttribute("href"),
        location.href,
      )
    )
      return;
    event.preventDefault();
    openLinkDestination(link);
  };
  const activateFileAnchor = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.key !== "Enter") return;
    const link = destination(event);
    // DOMPurify strips file:/drive-letter hrefs; keep these anchors operable
    // without permitting additional navigation schemes in sanitized Markdown.
    if (
      link?.kind === "file" &&
      link.element instanceof HTMLAnchorElement &&
      !link.element.hasAttribute("href")
    ) {
      event.preventDefault();
      link.element.click();
    }
  };
  document.addEventListener("mouseover", showDestination);
  document.addEventListener("focusin", showDestination);
  document.addEventListener("click", navigate);
  document.addEventListener("keydown", activateFileAnchor);
  return () => {
    document.removeEventListener("mouseover", showDestination);
    document.removeEventListener("focusin", showDestination);
    document.removeEventListener("click", navigate);
    document.removeEventListener("keydown", activateFileAnchor);
  };
}
