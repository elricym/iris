import type { EnvStatus } from "../mygo";

/** Material handed to the global inbox agent by one or more drops / pastes. */
export interface InboxPayload {
  /** Absolute paths from the native file drop (MyGo only). */
  paths: string[];
  /** In-memory files without a path (pasted screenshots, browser-only drops). */
  files: File[];
  urls: string[];
  texts: string[];
}

import { resolveRunner, type RunnerPref } from "./settings";

export type InboxRunner = "agy" | "claude" | "codex" | "gemini";

export const INBOX_RUNNERS: InboxRunner[] = ["agy", "claude", "codex", "gemini"];

/** Largest in-memory file sent over the bridge; bigger ones must be dropped from Finder. */
export const MAX_INBOX_BLOB_BYTES = 25 * 1024 * 1024;

export function emptyPayload(): InboxPayload {
  return { paths: [], files: [], urls: [], texts: [] };
}

export function payloadCount(p: InboxPayload): number {
  return p.paths.length + p.files.length + p.urls.length + p.texts.length;
}

export function isPayloadEmpty(p: InboxPayload): boolean {
  return payloadCount(p) === 0;
}

function uniq<T>(items: T[], key: (item: T) => string = (i) => String(i)): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    const k = key(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

export function mergePayload(a: InboxPayload, b: Partial<InboxPayload>): InboxPayload {
  return {
    paths: uniq([...a.paths, ...(b.paths ?? [])]),
    files: uniq([...a.files, ...(b.files ?? [])], (f) => `${f.name}:${f.size}:${f.lastModified}`),
    urls: uniq([...a.urls, ...(b.urls ?? [])]),
    texts: uniq([...a.texts, ...(b.texts ?? [])].filter((t) => t.trim() !== "")),
  };
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`）】」』，。；]+/gi;

/** Extracts http(s) links from free text, without trailing punctuation. */
export function extractUrls(text: string): string[] {
  const found = text.match(URL_RE) ?? [];
  return uniq(found.map((u) => u.replace(/[.,;:!?)\]}>]+$/, "")));
}

/**
 * Splits pasted / dropped text: a text made only of links becomes links (the agent fetches each);
 * anything else is kept verbatim as one text note.
 */
export function splitPastedText(text: string): { urls: string[]; texts: string[] } {
  const trimmed = text.trim();
  if (!trimmed) return { urls: [], texts: [] };
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const allLinks = lines.every((l) => /^https?:\/\/\S+$/i.test(l));
  if (allLinks) return { urls: extractUrls(trimmed), texts: [] };
  return { urls: [], texts: [trimmed] };
}

/** Parses a text/uri-list value: one URI per line, `#` lines are comments. */
export function parseUriList(value: string): string[] {
  return extractUrls(
    value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .join("\n")
  );
}

/** Whether a drag carries something from outside the page that the inbox can take. */
export function isExternalDragTypes(types: readonly string[] | null | undefined): boolean {
  if (!types) return false;
  return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
}

/** Typing targets keep native paste; the inbox only takes pastes aimed at the page itself. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as (Element & { isContentEditable?: boolean }) | null;
  if (!el || typeof (el as Element).closest !== "function") return false;
  if (el.closest("[data-inbox-paste-zone]")) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .cm-editor"));
}

/** The settings' default AI if installed, else the first installed one (review finding 11). */
export function pickDefaultRunner(env: EnvStatus | null, preferred: RunnerPref = "auto"): InboxRunner {
  return resolveRunner(
    preferred,
    Object.fromEntries(INBOX_RUNNERS.map((r) => [r, Boolean(env?.[r]?.available)])) as Record<InboxRunner, boolean>,
    INBOX_RUNNERS
  );
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

/** Display name for a pasted file; screenshots often arrive as a bare "image.png". */
export function blobDisplayName(file: File, index: number): string {
  const name = file.name?.trim();
  if (name && name !== "image.png") return name;
  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
  return `pasted-image-${index + 1}.${ext || "png"}`;
}

export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** Elements marked with this attribute take dropped files for the inbox (the sheet, the 文件「+」 button, the running-import button). */
export const INBOX_DROP_ZONE_ATTR = "data-inbox-drop-zone";

export function isInInboxDropZone(el: Element | null): boolean {
  return Boolean(el && typeof el.closest === "function" && el.closest(`[${INBOX_DROP_ZONE_ATTR}]`));
}

function trimSlashes(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Path of abs relative to root (slash-separated), "" for root itself, or null when outside. */
export function relativeInside(root: string, abs: string): string | null {
  if (!root || !abs) return null;
  const r = trimSlashes(root);
  const a = trimSlashes(abs);
  if (a === r) return "";
  return a.startsWith(r + "/") ? a.slice(r.length + 1) : null;
}

export function splitPath(abs: string): { dir: string; name: string } {
  const a = trimSlashes(abs);
  const idx = a.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: a };
  return { dir: idx === 0 ? "/" : a.slice(0, idx), name: a.slice(idx + 1) };
}

export type DroppedFileTarget =
  | { kind: "active"; rel: string }
  | { kind: "main"; rel: string }
  | { kind: "external"; path: string; dir: string; name: string };

/**
 * Where a file dropped for viewing should open: in place when it lives in the open draft (or the
 * main version), otherwise in the read-only preview.
 */
export function resolveDroppedFile(path: string, activeRoot: string, repoRoot: string): DroppedFileTarget {
  const inActive = relativeInside(activeRoot, path);
  if (inActive) return { kind: "active", rel: inActive };
  const inRepo = relativeInside(repoRoot, path);
  if (inRepo) return { kind: "main", rel: inRepo };
  const { dir, name } = splitPath(path);
  return { kind: "external", path, dir, name };
}

/**
 * Reads a DOM drop on an inbox drop zone. Dropped files only count when `takeFiles` is set (the
 * browser preview): in MyGo their real paths arrive through onFileDrop instead, and a Finder drag
 * also carries file:// URIs and path text that must not turn into links or notes.
 */
export function payloadFromDrop(
  dt: Pick<DataTransfer, "types" | "files" | "getData"> | null,
  takeFiles: boolean
): Partial<InboxPayload> {
  if (!dt) return {};
  const types = Array.from(dt.types ?? []);
  if (types.includes("Files")) {
    return takeFiles ? { files: Array.from(dt.files ?? []) } : {};
  }
  const uris = types.includes("text/uri-list") ? parseUriList(dt.getData("text/uri-list")) : [];
  if (uris.length > 0) return { urls: uris };
  return splitPastedText(dt.getData("text/plain") ?? "");
}

/** The two halves of the full-window drop overlay. */
export type DropZone = "view" | "import";

/** How long a zone picked in the overlay stays valid while MyGo delivers the native paths. */
export const DROP_ZONE_TTL_MS = 3000;

/**
 * Decides what a native file drop does. The overlay zone the user let go on wins; with the inbox
 * sheet open (no overlay is shown over a dialog) files join the sheet; otherwise they are viewed.
 */
export function decideDropAction(opts: {
  sheetOpen: boolean;
  zone: DropZone | null;
  zoneAgeMs: number;
  onInboxTarget: boolean;
}): DropZone {
  if (opts.sheetOpen) return "import";
  if (opts.zone && opts.zoneAgeMs <= DROP_ZONE_TTL_MS) return opts.zone;
  return opts.onInboxTarget ? "import" : "view";
}
