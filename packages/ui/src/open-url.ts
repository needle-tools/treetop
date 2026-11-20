/**
 * Open a URL or file path in the user's default app. Routes through the daemon
 * so it works in both the browser and the native WKWebView app (where
 * window.open doesn't reach the OS browser).
 */
import { apiUrl } from "./api";

const DEFAULT_BROWSER_PROTOCOLS = new Set([
  "http:",
  "https:",
  "mailto:",
  "file:",
]);

const WINDOW_OPEN_FALLBACK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i;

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
  if (SCHEME_RE.test(href)) return false;
  return true;
}

export function resolveLocalFileMarkdownHref(
  href: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  if (!isLocalFileMarkdownHref(href)) return null;
  const value = href!;

  if (value.startsWith("file://")) {
    try {
      const url = new URL(value);
      const path = decodeUrlPath(url.pathname);
      if (url.hostname && url.hostname !== "localhost")
        return normalizeWindowsPath(`\\\\${url.hostname}${path}`);
      if (/^\/[a-z]:\//i.test(path)) return normalizeWindowsPath(path.slice(1));
      return path;
    } catch {
      return null;
    }
  }

  const pathPart = decodeUrlPath(value.split(/[?#]/, 1)[0] ?? "");
  if (!pathPart || pathPart.startsWith("~")) return null;
  if (WINDOWS_ABSOLUTE_PATH.test(pathPart))
    return normalizeWindowsPath(pathPart);
  if (pathPart.startsWith("/")) return normalizePosixPath(pathPart);
  if (cwd && WINDOWS_ABSOLUTE_PATH.test(cwd))
    return normalizeWindowsPath(`${cwd}\\${pathPart}`);
  if (!cwd || !cwd.startsWith("/")) return null;
  return normalizePosixPath(`${cwd}/${pathPart}`);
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

export function openUrl(url: string, daemonId?: string): void {
  fetch(apiUrl("/api/open-default", daemonId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: url }),
  }).catch(() => {
    if (!shouldUseWindowOpenFallback(url)) return;
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

export interface LinkDestination {
  element: HTMLElement;
  target: string;
  kind: "file" | "link" | "action";
  daemonId?: string;
}

/** Resolve the same target for hover, navigation and context actions. */
export function linkDestinationForElement(
  element: Element | null,
  currentHref: string,
): LinkDestination | null {
  const link = element?.closest<HTMLElement>(
    "a[href], [data-supergit-file-href], [data-supergit-link-target]",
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
  if (fileHref) {
    const path = resolveLocalFileMarkdownHref(fileHref, cwd);
    if (path)
      return {
        element: link,
        target: path,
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
    openUrl(link.target, link.kind === "file" ? link.daemonId : undefined);
  };
  document.addEventListener("mouseover", showDestination);
  document.addEventListener("focusin", showDestination);
  document.addEventListener("click", navigate);
  return () => {
    document.removeEventListener("mouseover", showDestination);
    document.removeEventListener("focusin", showDestination);
    document.removeEventListener("click", navigate);
  };
}
